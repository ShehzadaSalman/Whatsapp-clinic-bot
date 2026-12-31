import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import {
  deleteUserData,
  findUserByWaId,
  getConversation,
  getUserById,
  listUpcomingAppointments,
  maskIdentifier,
  openDatabase,
  resumeBot,
  type Db,
} from './db';
import type { User } from './types';

interface ParsedArgs {
  command: string | null;
  flags: Set<string>;
  values: Map<string, string>;
}

function parseArgs(argv: string[]): ParsedArgs {
  const flags = new Set<string>();
  const values = new Map<string, string>();
  let command: string | null = null;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg.startsWith('--')) {
      const key = arg.slice(2);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('--')) {
        values.set(key, next);
        i += 1;
      } else {
        flags.add(key);
      }
    } else if (!command) {
      command = arg;
    }
  }
  return { command, flags, values };
}

function usage(): void {
  console.log(`Clinic receptionist admin (operates on DB_PATH, default ./data/clinic.db)

Usage:
  admin list [--paused] [--json]
      List conversations with masked contact identifiers and pause state.

  admin resume --user <id> | --phone <wa_id> | --bsuid <bsuid>
      Turn auto-replies back on for one person and clear any stale flow.

  admin delete --user <id> | --phone <wa_id> | --bsuid <bsuid> --confirm
      Permanently delete one person and all linked data (privacy request).
      Without --confirm it only reports what would be deleted.

Selectors:
  --user    internal user number shown as U<number> in list output
  --phone   full WhatsApp wa_id digits (only needed on the command line)
  --bsuid   business-scoped user ID

Examples:
  npm run admin -- list
  npm run admin -- list --paused --json
  npm run admin -- resume --user 7
  npm run admin -- delete --phone 923001234567 --confirm

Production build: node dist/admin.js <command> ...
`);
}

function resolveUser(db: Db, args: ParsedArgs): User {
  const selectors: Array<[string, string]> = [];
  for (const key of ['user', 'phone', 'bsuid']) {
    const value = args.values.get(key);
    if (value !== undefined) selectors.push([key, value]);
  }
  if (selectors.length !== 1) {
    throw new Error('Provide exactly one selector: --user <id>, --phone <wa_id> or --bsuid <bsuid>');
  }
  const [kind, raw] = selectors[0];
  let user: User | null = null;
  if (kind === 'user') {
    if (!/^\d+$/.test(raw)) throw new Error('--user must be a positive integer');
    user = getUserById(db, Number(raw));
  } else if (kind === 'phone') {
    const waId = raw.replace(/\D/g, '');
    if (!waId) throw new Error('--phone must contain digits');
    user = findUserByWaId(db, waId);
  } else {
    const row = db.prepare('SELECT * FROM users WHERE bsuid = ?').get(raw) as any;
    if (row) {
      user = {
        id: row.id,
        waId: row.wa_id,
        bsuid: row.bsuid,
        parentBsuid: row.parent_bsuid,
        lastInboundAt: row.last_inbound_at,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
      };
    }
  }
  if (!user) throw new Error(`No user found for ${kind} selector`);
  return user;
}

function iso(ms: number | null): string {
  return ms === null ? '-' : new Date(ms).toISOString();
}

function listCommand(db: Db, args: ParsedArgs): void {
  const rows = db
    .prepare(
      // Expired chats are purged but bookings are kept, so also list customers
      // who only have appointments; otherwise staff could not find them.
      `SELECT u.id AS user_id, COALESCE(c.language, '-') AS language, COALESCE(c.mode, 'bot') AS mode,
              c.handover_reason, c.handover_at, COALESCE(c.updated_at, u.updated_at) AS updated_at,
              u.wa_id, u.bsuid
       FROM users u LEFT JOIN conversations c ON c.user_id = u.id
       WHERE c.user_id IS NOT NULL OR EXISTS (SELECT 1 FROM appointments a WHERE a.user_id = u.id)
       ORDER BY updated_at DESC, u.id DESC`,
    )
    .all() as any[];

  const now = Date.now();
  const entries = rows
    .filter((row) => !args.flags.has('paused') || row.mode === 'human')
    .map((row) => {
      const upcoming = listUpcomingAppointments(db, row.user_id, now).length;
      return {
        userRef: `U${row.user_id}`,
        mode: row.mode,
        language: row.language,
        phoneMasked: maskIdentifier(row.wa_id),
        bsuidMasked: maskIdentifier(row.bsuid),
        handoverReason: row.handover_reason,
        handoverAt: row.handover_at ? new Date(row.handover_at).toISOString() : null,
        upcomingAppointments: upcoming,
        updatedAt: new Date(row.updated_at).toISOString(),
      };
    });

  if (args.flags.has('json')) {
    console.log(JSON.stringify(entries, null, 2));
    return;
  }
  if (entries.length === 0) {
    console.log(args.flags.has('paused') ? 'No paused conversations.' : 'No conversations yet.');
    return;
  }

  console.log('USER  MODE   LANG      PHONE             BSUID             HANDOVER              UPCOMING  UPDATED');
  for (const entry of entries) {
    const handover = entry.handoverReason
      ? `${entry.handoverReason}@${entry.handoverAt ?? '-'}`
      : '-';
    console.log(
      [
        entry.userRef.padEnd(5),
        entry.mode.padEnd(6),
        entry.language.padEnd(9),
        entry.phoneMasked.padEnd(17),
        entry.bsuidMasked.padEnd(17),
        handover.padEnd(21),
        String(entry.upcomingAppointments).padEnd(9),
        entry.updatedAt,
      ].join(' '),
    );
  }
}

function resumeCommand(db: Db, args: ParsedArgs): void {
  const user = resolveUser(db, args);
  const before = getConversation(db, user.id, Date.now());
  const after = resumeBot(db, user.id, Date.now());
  console.log(
    `U${user.id}: mode ${before.mode} -> ${after.mode}; flow cleared; handover state cleared. Auto-replies are on.`,
  );
}

function deleteCommand(db: Db, args: ParsedArgs): void {
  const user = resolveUser(db, args);
  if (!args.flags.has('confirm')) {
    const counts = {
      userId: user.id,
      userRef: `U${user.id}`,
      phoneMasked: maskIdentifier(user.waId),
      bsuidMasked: maskIdentifier(user.bsuid),
    };
    console.log(
      `Would permanently delete ${JSON.stringify(counts)} and all linked conversations, appointments, processed message IDs and outbound status rows.`,
    );
    console.log('Nothing was deleted. Re-run with --confirm to perform the deletion.');
    return;
  }
  const counts = deleteUserData(db, user.id);
  console.log(JSON.stringify({ deleted: true, ...counts }, null, 2));
}

function main(): void {
  const args = parseArgs(process.argv.slice(2));
  if (!args.command || args.command === 'help' || args.flags.has('help')) {
    usage();
    return;
  }

  const dbPath = process.env.DB_PATH?.trim() || './data/clinic.db';
  if (dbPath !== ':memory:' && !dbPath.startsWith('file:') && !fs.existsSync(path.resolve(dbPath))) {
    throw new Error(`Database not found at ${path.resolve(dbPath)}. Set DB_PATH to the server's database file.`);
  }
  const db = openDatabase(dbPath);
  try {
    if (args.command === 'list') listCommand(db, args);
    else if (args.command === 'resume') resumeCommand(db, args);
    else if (args.command === 'delete') deleteCommand(db, args);
    else throw new Error(`Unknown command: ${args.command}`);
  } finally {
    db.close();
  }
}

try {
  main();
} catch (error: any) {
  console.error(`Error: ${error?.message ?? 'unknown error'}`);
  console.error('Run with --help for usage.');
  process.exitCode = 1;
}
