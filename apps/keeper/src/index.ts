import 'dotenv/config';
import { logger } from '@windmill/shared';
import { provider, signer } from './provider';
import { config } from './config';
import { runMatchCycle } from './matcher';
import { startScheduler, stopScheduler } from './scheduler';

let stopping = false;
let currentCycle: Promise<void> | null = null;
let loopPromise: Promise<void> | null = null;
let sleepTimer: ReturnType<typeof setTimeout> | null = null;
let wakeSleep: (() => void) | null = null;
let shuttingDown = false;

function waitForNextCycle(ms: number): Promise<void> {
    return new Promise((resolve) => {
        wakeSleep = () => {
            wakeSleep = null;
            resolve();
        };
        sleepTimer = setTimeout(() => {
            sleepTimer = null;
            wakeSleep = null;
            resolve();
        }, ms);
    });
}

async function schedulerLoop(): Promise<void> {
    while (!stopping) {
        currentCycle = runMatchCycle();
        try {
            await currentCycle;
        } catch (err) {
            logger.error({ err }, 'Unhandled error in match cycle');
        } finally {
            currentCycle = null;
        }

        if (stopping) break;
        await waitForNextCycle(config.pollIntervalMs);
    }
}

async function shutdown(signal: string): Promise<void> {
    if (shuttingDown) return;
    shuttingDown = true;
    stopping = true;

    logger.info({ signal }, 'Shutting down');

    if (sleepTimer) {
        clearTimeout(sleepTimer);
        sleepTimer = null;
    }
    if (wakeSleep) wakeSleep();

    stopScheduler();

    try {
        if (currentCycle) await currentCycle;
        if (loopPromise) await loopPromise;
    } catch (err) {
        logger.error({ err }, 'Error while awaiting in-flight cycle during shutdown');
    }

    process.exit(0);
}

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
    loopPromise = schedulerLoop();

    process.once('SIGTERM', () => {
        void shutdown('SIGTERM');
    });
    process.once('SIGINT', () => {
        void shutdown('SIGINT');
    });
}

main().catch((err: unknown) => {
    console.error('Fatal startup error:', err);
    process.exit(1);
});
