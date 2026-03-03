// ABI for WindmillExchange.sol.
// Regenerate from: out/WindmillExchange.sol/WindmillExchange.json after `forge build`.
//
// pairOrders key = keccak256(abi.encode(buyToken, sellToken))  <- 32-byte padded, NOT encodePacked

export const WINDMILL_ABI = [
    // View
    'function nextOrderId() view returns (uint256)',
    'function getOrder(uint256 orderId) view returns (address maker, address buyToken, address sellToken, uint256 buyAmount, uint256 sellAmount, uint256 expiry, bool active)',
    'function priceAt(uint256 orderId, uint256 timestamp) view returns (uint256)',
    'function pairOrders(bytes32 key) view returns (uint256[])',

    // Write
    'function placeOrder(address buyToken, address sellToken, uint256 buyAmount, uint256 sellAmount, uint256 startPrice, int256 slope, uint256 endPrice, uint256 expiry) returns (uint256 orderId)',
    'function cancelOrder(uint256 orderId)',
    'function matchOrders(uint256 buyOrderId, uint256 sellOrderId)',
    'function withdrawResidual(uint256 orderId)',

    // Events
    'event OrderPlaced(uint256 indexed orderId, address indexed maker, address buyToken, address sellToken, uint256 buyAmount, uint256 sellAmount, uint256 startPrice, int256 slope, uint256 endPrice, uint256 expiry)',
    'event OrderCancelled(uint256 indexed orderId, address indexed maker, uint256 refundAmount)',
    'event OrderMatched(uint256 indexed buyOrderId, uint256 indexed sellOrderId, uint256 fillSell, uint256 fillBuy, uint256 settlementPrice, address keeper)',
    'event ResidualWithdrawn(uint256 indexed orderId, address indexed maker, uint256 amount)',
] as const;

export type OrderView = {
    maker: string;
    buyToken: string;
    sellToken: string;
    buyAmount: bigint;
    sellAmount: bigint;
    expiry: bigint;
    active: boolean;
};
