import { requireEnv } from '@windmill/shared';

export const config = {
    rpcUrl: requireEnv('RPC_URL'),
    privateKey: requireEnv('PRIVATE_KEY'),
    contractAddress: requireEnv('CONTRACT_ADDRESS'),
    pollIntervalMs: (() => {
        const v = parseInt(process.env['POLL_INTERVAL_MS'] ?? '5000', 10);
        if (isNaN(v) || v < 100) throw new Error('POLL_INTERVAL_MS must be a number >= 100');
        return v;
    })(),
};
