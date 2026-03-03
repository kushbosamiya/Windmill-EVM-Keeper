import { logger } from '@windmill/shared';
import { provider, signer } from './provider';
import { config } from './config';
import { runMatchCycle } from './matcher';
import { startScheduler, stopScheduler } from './scheduler';

async function main(): Promise<void> {
    const network = await provider.getNetwork();
    const address = await signer.getAddress();

    logger.info(
        {
            chain: network.name,
            chainId: network.chainId.toString(),
            keeper: address,
            contract: config.contractAddress,
            pollIntervalMs: config.pollIntervalMs,
        },
        'Windmill Keeper started'
    );

    await startScheduler();
    await runMatchCycle();

    const timer = setInterval(() => {
        runMatchCycle().catch((err) =>
            logger.error({ err }, 'Unhandled error in match cycle')
        );
    }, config.pollIntervalMs);

    function shutdown(signal: string): void {
        logger.info({ signal }, 'Shutting down');
        clearInterval(timer);
        stopScheduler();
        process.exit(0);
    }

    process.on('SIGTERM', () => shutdown('SIGTERM'));
    process.on('SIGINT', () => shutdown('SIGINT'));
}

main().catch((err: unknown) => {
    console.error('Fatal startup error:', err);
    process.exit(1);
});
