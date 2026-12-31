import 'dotenv/config';
import { loadConfig } from './config';
import { createAiClient } from './ai';
import { createApp } from './app';
import { openDatabase } from './db';
import { ConversationEngine } from './engine';
import { Logger } from './logger';
import { MessagingService } from './messaging';
import { WebhookProcessor } from './processor';
import { startRetentionJob } from './retention';
import { StaffNotifier } from './staff';
import { WhatsAppClient } from './whatsapp';

function main(): void {
  const config = loadConfig(process.env);
  const logger = new Logger(config.logLevel);
  const db = openDatabase(config.dbPath);

  const ai = createAiClient(config.ai);
  const whatsapp = new WhatsAppClient(config.whatsapp, logger);
  const messenger = new MessagingService(db, whatsapp, config, logger);
  const notifier = new StaffNotifier(db, whatsapp, config, logger);
  const engine = new ConversationEngine({ db, ai, clinic: config.clinic, logger });
  const processor = new WebhookProcessor({
    db,
    engine,
    messenger,
    notifier,
    logger,
    now: () => Date.now(),
  });
  const app = createApp({ config, processor, logger });
  const retention = startRetentionJob({ db, logger, retentionDays: config.retentionDays });

  if (!config.staff.whatsappNumber && !config.staff.alertWebhookUrl) {
    logger.error('staff_notification_unconfigured_at_startup', {
      message: 'Handovers will pause auto-replies but staff will not be alerted. Set STAFF_ALERT_WEBHOOK_URL and/or STAFF_WHATSAPP_NUMBER.',
    });
  }

  const server = app.listen(config.port, config.host, () => {
    logger.info('server_started', {
      port: config.port,
      host: config.host,
      dbPath: config.dbPath,
      whatsappApiVersion: config.whatsapp.apiVersion,
      aiProvider: config.ai.provider,
      aiModel: config.ai.model,
      retentionDays: config.retentionDays,
      timezone: config.clinic.timezone,
    });
  });

  let shuttingDown = false;
  const shutdown = (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info('server_shutdown_started', { signal });
    retention.stop();
    server.close();
    server.closeIdleConnections?.();
    const force = setTimeout(() => {
      logger.warn('server_shutdown_forced');
      db.close();
      process.exit(0);
    }, 15_000);
    force.unref();

    void processor
      .waitForIdle()
      .catch(() => undefined)
      .then(() => {
        clearTimeout(force);
        db.close();
        logger.info('server_stopped');
        process.exit(0);
      });
  };

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('unhandledRejection', (reason: any) => {
    logger.error('unhandled_rejection', { error: reason?.name ?? 'Error' });
  });
  process.on('uncaughtException', (error: Error) => {
    logger.error('uncaught_exception', { error: error?.name ?? 'Error' });
    shutdown('uncaughtException');
  });
}

try {
  main();
} catch (error: any) {
  // Startup errors only mention variable names / paths, never secret values.
  console.error(`Failed to start: ${error?.message ?? 'unknown error'}`);
  process.exit(1);
}
