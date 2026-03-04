import { defineConfig } from 'vitest/config';
import { config } from 'dotenv';
import { resolve } from 'path';

const envResult = config({ path: resolve(__dirname, '.env.test') });
if (!envResult.parsed) {
    throw new Error('Failed to load apps/keeper/.env.test');
}

const requiredKeys = [
    'RPC_URL',
    'PRIVATE_KEY',
    'CONTRACT_ADDRESS',
    'POLL_INTERVAL_MS',
    'TEST_BUY_TOKEN',
    'TEST_SELL_TOKEN',
    'TEST_MAKER_A',
    'TEST_MAKER_B',
];

for (const key of requiredKeys) {
    const value = envResult.parsed[key];
    if (!value || value.trim() === '') {
        throw new Error(`Missing required test env var in apps/keeper/.env.test: ${key}`);
    }
}

const testEnv = envResult.parsed;

export default defineConfig({
    test: {
        environment: 'node',
        env: testEnv,
        include: ['src/**/*.test.ts', 'src/**/*.spec.ts'],
        exclude: ['dist/**'],
    },
});
