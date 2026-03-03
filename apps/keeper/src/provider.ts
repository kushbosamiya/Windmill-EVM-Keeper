import { JsonRpcProvider, Wallet } from 'ethers';
import { config } from './config';

export const provider = new JsonRpcProvider(config.rpcUrl);
export const signer = new Wallet(config.privateKey, provider);
