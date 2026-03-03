import 'dotenv/config';
import Database from 'better-sqlite3';
import { Contract, JsonRpcProvider } from 'ethers';
import { serve } from '@hono/node-server';
import { Hono } from 'hono';
import { logger } from '@windmill/shared';
import { WINDMILL_ABI } from '@windmill/abis';

function requireEnv(key: string): string {
    const val = process.env[key];
    if (!val || val.trim() === '') throw new Error(`Missing required env var: ${key}`);
    return val.trim();
}

const RPC_URL          = requireEnv('RPC_URL');
const CONTRACT_ADDRESS = requireEnv('CONTRACT_ADDRESS');
const DB_PATH          = process.env['DB_PATH'] ?? './windmill.db';
const PORT             = parseInt(process.env['API_PORT'] ?? '3000', 10);

const db = new Database(DB_PATH);
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

db.exec(`
  CREATE TABLE IF NOT EXISTS orders (
    id           INTEGER PRIMARY KEY,
    maker        TEXT    NOT NULL,
    buy_token    TEXT    NOT NULL,
    sell_token   TEXT    NOT NULL,
    buy_amount   TEXT    NOT NULL,
    sell_amount  TEXT    NOT NULL,
    start_price  TEXT    NOT NULL,
    slope        TEXT    NOT NULL,
    end_price    TEXT    NOT NULL,
    expiry       INTEGER NOT NULL,
    placed_at    INTEGER NOT NULL,
    status       TEXT    NOT NULL
  );
  CREATE TABLE IF NOT EXISTS trades (
    id               INTEGER PRIMARY KEY AUTOINCREMENT,
    buy_order_id     INTEGER NOT NULL,
    sell_order_id    INTEGER NOT NULL,
    fill_sell        TEXT    NOT NULL,
    fill_buy         TEXT    NOT NULL,
    settlement_price TEXT    NOT NULL,
    tx_hash          TEXT    NOT NULL,
    block_number     INTEGER NOT NULL,
    block_timestamp  INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS sync_state (
    id         INTEGER PRIMARY KEY CHECK (id = 1),
    last_block INTEGER NOT NULL DEFAULT 0
  );
  INSERT OR IGNORE INTO sync_state VALUES (1, 0);
`);

const stmtUpsertOrder = db.prepare(`
  INSERT INTO orders (id, maker, buy_token, sell_token, buy_amount, sell_amount,
                      start_price, slope, end_price, expiry, placed_at, status)
  VALUES (@id, @maker, @buy_token, @sell_token, @buy_amount, @sell_amount,
          @start_price, @slope, @end_price, @expiry, @placed_at, @status)
  ON CONFLICT(id) DO NOTHING
`);
const stmtCancelOrder    = db.prepare(`UPDATE orders SET status = 'cancelled' WHERE id = ?`);
const stmtFillOrder      = db.prepare(`UPDATE orders SET status = 'filled'    WHERE id = ?`);
const stmtInsertTrade    = db.prepare(`
  INSERT INTO trades (buy_order_id, sell_order_id, fill_sell, fill_buy,
                      settlement_price, tx_hash, block_number, block_timestamp)
  VALUES (@buy_order_id, @sell_order_id, @fill_sell, @fill_buy,
          @settlement_price, @tx_hash, @block_number, @block_timestamp)
`);
const stmtUpdateLastBlock = db.prepare(`UPDATE sync_state SET last_block = ? WHERE id = 1`);
const stmtGetLastBlock    = db.prepare<[], { last_block: number }>(`SELECT last_block FROM sync_state WHERE id = 1`);

const provider = new JsonRpcProvider(RPC_URL);
const contract  = new Contract(CONTRACT_ADDRESS, WINDMILL_ABI, provider);

async function processOrderPlaced(
    orderId: bigint, maker: string, buyToken: string, sellToken: string,
    buyAmount: bigint, sellAmount: bigint, startPrice: bigint,
    slope: bigint, endPrice: bigint, expiry: bigint,
    event: { log: { blockNumber: number; transactionHash: string } }
): Promise<void> {
    const block = await provider.getBlock(event.log.blockNumber);
    stmtUpsertOrder.run({
        id: Number(orderId), maker: maker.toLowerCase(),
        buy_token: buyToken.toLowerCase(), sell_token: sellToken.toLowerCase(),
        buy_amount: buyAmount.toString(), sell_amount: sellAmount.toString(),
        start_price: startPrice.toString(), slope: slope.toString(),
        end_price: endPrice.toString(), expiry: Number(expiry),
        placed_at: block?.timestamp ?? 0, status: 'open',
    });
}

function processOrderCancelled(orderId: bigint): void {
    stmtCancelOrder.run(Number(orderId));
}

async function processOrderMatched(
    buyOrderId: bigint, sellOrderId: bigint,
    fillSell: bigint, fillBuy: bigint, settlementPrice: bigint,
    _keeper: string,
    event: { log: { blockNumber: number; transactionHash: string } }
): Promise<void> {
    const block = await provider.getBlock(event.log.blockNumber);
    stmtInsertTrade.run({
        buy_order_id: Number(buyOrderId), sell_order_id: Number(sellOrderId),
        fill_sell: fillSell.toString(), fill_buy: fillBuy.toString(),
        settlement_price: settlementPrice.toString(),
        tx_hash: event.log.transactionHash,
        block_number: event.log.blockNumber, block_timestamp: block?.timestamp ?? 0,
    });
    stmtFillOrder.run(Number(buyOrderId));
    stmtFillOrder.run(Number(sellOrderId));
}

async function replayAndSubscribe(): Promise<void> {
    const { last_block } = stmtGetLastBlock.get()!;
    const fromBlock = last_block + 1;
    logger.info({ fromBlock }, 'Replaying events');

    for (const ev of await contract.queryFilter(contract.filters['OrderPlaced'](), fromBlock)) {
        const a = (ev as any).args;
        await processOrderPlaced(a[0], a[1], a[2], a[3], a[4], a[5], a[6], a[7], a[8], a[9],
            { log: { blockNumber: ev.blockNumber, transactionHash: ev.transactionHash } });
    }
    for (const ev of await contract.queryFilter(contract.filters['OrderCancelled'](), fromBlock)) {
        processOrderCancelled((ev as any).args[0]);
    }
    for (const ev of await contract.queryFilter(contract.filters['OrderMatched'](), fromBlock)) {
        const a = (ev as any).args;
        await processOrderMatched(a[0], a[1], a[2], a[3], a[4], a[5],
            { log: { blockNumber: ev.blockNumber, transactionHash: ev.transactionHash } });
    }

    stmtUpdateLastBlock.run(await provider.getBlockNumber());
    logger.info('Replay complete; subscribing to live events');

    contract.on(contract.filters['OrderPlaced'](),
        (orderId, maker, buyToken, sellToken, buyAmount, sellAmount, startPrice, slope, endPrice, expiry, event) => {
            processOrderPlaced(orderId, maker, buyToken, sellToken, buyAmount, sellAmount, startPrice, slope, endPrice, expiry, event)
                .then(() => stmtUpdateLastBlock.run(event.log.blockNumber))
                .catch((err) => logger.error({ err }, 'Error indexing OrderPlaced'));
        });
    contract.on(contract.filters['OrderCancelled'](), (orderId, _maker, _refund, event) => {
        processOrderCancelled(orderId);
        stmtUpdateLastBlock.run(event.log.blockNumber);
    });
    contract.on(contract.filters['OrderMatched'](), (buyOrderId, sellOrderId, fillSell, fillBuy, settlementPrice, keeper, event) => {
        processOrderMatched(buyOrderId, sellOrderId, fillSell, fillBuy, settlementPrice, keeper, event)
            .then(() => stmtUpdateLastBlock.run(event.log.blockNumber))
            .catch((err) => logger.error({ err }, 'Error indexing OrderMatched'));
    });
}

const app = new Hono();

app.get('/health', (c) => {
    const row = stmtGetLastBlock.get()!;
    return c.json({ ok: true, syncedBlock: row.last_block });
});

app.get('/orders', (c) => {
    const pair   = c.req.query('pair');
    const status = c.req.query('status');
    const page   = Math.max(1, parseInt(c.req.query('page') ?? '1', 10));
    const limit  = Math.min(100, Math.max(1, parseInt(c.req.query('limit') ?? '20', 10)));
    const offset = (page - 1) * limit;

    let sql = 'SELECT * FROM orders WHERE 1=1';
    const params: (string | number)[] = [];
    if (pair) {
        const [tokenA, tokenB] = pair.toLowerCase().split('-');
        if (tokenA && tokenB) {
            sql += ' AND ((buy_token = ? AND sell_token = ?) OR (buy_token = ? AND sell_token = ?))';
            params.push(tokenA, tokenB, tokenB, tokenA);
        }
    }
    if (status) { sql += ' AND status = ?'; params.push(status); }
    sql += ' ORDER BY id DESC LIMIT ? OFFSET ?';
    params.push(limit, offset);

    return c.json({ orders: db.prepare(sql).all(...params), page, limit });
});

app.get('/orders/:id', (c) => {
    const id = parseInt(c.req.param('id'), 10);
    if (isNaN(id)) return c.json({ error: 'invalid id' }, 400);
    const order = db.prepare('SELECT * FROM orders WHERE id = ?').get(id);
    if (!order) return c.json({ error: 'not found' }, 404);
    return c.json(order);
});

app.get('/trades', (c) => {
    const pair   = c.req.query('pair');
    const page   = Math.max(1, parseInt(c.req.query('page') ?? '1', 10));
    const limit  = Math.min(100, Math.max(1, parseInt(c.req.query('limit') ?? '20', 10)));
    const offset = (page - 1) * limit;

    let sql: string;
    let params: (string | number)[];
    if (pair) {
        const [tokenA, tokenB] = pair.toLowerCase().split('-');
        if (tokenA && tokenB) {
            sql = `SELECT t.* FROM trades t
                   JOIN orders ob ON ob.id = t.buy_order_id
                   JOIN orders os ON os.id = t.sell_order_id
                   WHERE (ob.buy_token = ? AND ob.sell_token = ?)
                      OR (ob.buy_token = ? AND ob.sell_token = ?)
                   ORDER BY t.id DESC LIMIT ? OFFSET ?`;
            params = [tokenA, tokenB, tokenB, tokenA, limit, offset];
        } else {
            sql = 'SELECT * FROM trades ORDER BY id DESC LIMIT ? OFFSET ?';
            params = [limit, offset];
        }
    } else {
        sql = 'SELECT * FROM trades ORDER BY id DESC LIMIT ? OFFSET ?';
        params = [limit, offset];
    }
    return c.json({ trades: db.prepare(sql).all(...params), page, limit });
});

app.get('/metrics', (c) => {
    const total = (t: string) => (db.prepare(`SELECT COUNT(*) as c FROM ${t}`).get() as { c: number }).c;
    const open  = (db.prepare(`SELECT COUNT(*) as c FROM orders WHERE status = 'open'`).get() as { c: number }).c;
    return c.json({ totalOrders: total('orders'), openOrders: open, totalTrades: total('trades') });
});

replayAndSubscribe().catch((err) => {
    logger.error({ err }, 'Indexer failed to start');
});

serve({ fetch: app.fetch, port: PORT }, () => {
    logger.info({ port: PORT }, 'Windmill API listening');
});
