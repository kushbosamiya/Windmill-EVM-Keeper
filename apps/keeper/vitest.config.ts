import { defineConfig } from 'vitest/config';
import { config } from 'dotenv';
import { resolve } from 'path';

const testEnv = config({ path: resolve(__dirname, '.env.test') }).parsed ?? {};

export default defineConfig({
    test: {
        environment: 'node',
        env: testEnv,
    },
});
