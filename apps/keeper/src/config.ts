import { requireEnv } from '@windmill/shared';

export const config = {
    rpcUrl: requireEnv('RPC_URL'),
    privateKey: requireEnv('PRIVATE_KEY'),
    contractAddress: requireEnv('CONTRACT_ADDRESS'),
    pollIntervalMs: (() => {
        const raw = process.env['POLL_INTERVAL_MS'] ?? '5000';
        if (!/^\d+$/.test(raw)) {
            throw new Error('POLL_INTERVAL_MS must be an integer in [100, 2147483647]');
        }
        const value = Number(raw);
        if (!Number.isInteger(value) || value < 100 || value > 2_147_483_647) {
            throw new Error('POLL_INTERVAL_MS must be an integer in [100, 2147483647]');
        }
        return value;
    })(),
};
