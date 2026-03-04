import { Contract, AbiCoder, keccak256, type ContractTransactionResponse } from 'ethers';
import { WINDMILL_ABI, type OrderView } from '@windmill/abis';
import { provider, signer } from './provider';
import { config } from './config';

export const windmillRead = new Contract(config.contractAddress, WINDMILL_ABI, provider);
export interface WindmillWriteContract {
    matchOrders(buyOrderId: bigint, sellOrderId: bigint): Promise<ContractTransactionResponse>;
}

export const windmillWrite = new Contract(config.contractAddress, WINDMILL_ABI, signer) as Contract & WindmillWriteContract;

export async function getOrder(id: bigint): Promise<OrderView> {
    const r = await windmillRead['getOrder'](id);
    return {
        maker: r[0] as string,
        buyToken: r[1] as string,
        sellToken: r[2] as string,
        buyAmount: r[3] as bigint,
        sellAmount: r[4] as bigint,
        expiry: r[5] as bigint,
        active: r[6] as boolean,
    };
}

// abi.encode (32-byte padded) — must match the contract; NOT abi.encodePacked.
export async function getPairOrderIds(buyToken: string, sellToken: string): Promise<bigint[]> {
    const key = keccak256(
        AbiCoder.defaultAbiCoder().encode(['address', 'address'], [buyToken, sellToken])
    );
    return windmillRead['pairOrders'](key) as Promise<bigint[]>;
}

export async function priceAt(orderId: bigint, timestamp: bigint): Promise<bigint> {
    return windmillRead['priceAt'](orderId, timestamp) as Promise<bigint>;
}
