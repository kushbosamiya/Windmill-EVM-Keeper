import pino from 'pino';

const prettyLogs =
  process.env['LOG_PRETTY'] === '1' ||
  process.env['LOG_PRETTY'] === 'true' ||
  process.env['NODE_ENV'] !== 'production';

const loggerConfig: Parameters<typeof pino>[0] = {
  level: process.env['LOG_LEVEL'] ?? 'info',
};

if (prettyLogs) {
  loggerConfig.transport = {
    target: 'pino-pretty',
    options: { colorize: true },
  };
}

export const logger = pino(loggerConfig);
