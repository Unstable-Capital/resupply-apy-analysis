import { ethers } from 'ethers';
import { PairConfig } from '../types';

// =============================================================================
// RESUPPLY PROTOCOL ADDRESSES
// =============================================================================

// Core protocol contracts
export const PROTOCOL_CONTRACTS = {
  EMISSIONS_CONTROLLER: '0x33333333df05b0D52edD13D230461E5A0f5a4706',
  RSUP_TOKEN: '0x419905009e4656fdC02418C7Df35B1E61Ed5F726',
  CORE: '0xc07e000044F95655c11fda4cD37F70A94d7e0a7d',
  TREASURY: '0x4444444455bF42de586A88426E5412971eA48324',
  VOTER: '0x11111111084a560ea5755Ed904a57e5411888C28',
  GOVERNANCE_STAKER: '0x22222222E9fE38F6f1FC8C61b25228adB4D8B953',
  REUSD: '0x57aB1E0003F623289CD798B1824Be09a793e4Bec',
};

// Resupply crvUSD pair addresses
export const PAIRS: Record<string, PairConfig> = {
  PAIR_CURVELEND_SFRXUSD_CRVUSD: {
    address: '0xC5184cccf85b81EDdc661330acb3E41bd89F34A1',
    name: 'sfrxUSD/crvUSD',
    collateralSymbol: 'sfrxUSD',
    underlyingPoolId: undefined,
  },
  PAIR_CURVELEND_SDOLA_CRVUSD: {
    address: '0x27AB448a75d548ECfF73f8b4F36fCc9496768797',
    name: 'sDOLA/crvUSD',
    collateralSymbol: 'sDOLA',
    underlyingPoolId: undefined,
  },
  PAIR_CURVELEND_SUSDE_CRVUSD: {
    address: '0x39Ea8e7f44E9303A7441b1E1a4F5731F1028505C',
    name: 'sUSDe/crvUSD',
    collateralSymbol: 'sUSDe',
    underlyingPoolId: undefined,
  },
  PAIR_CURVELEND_USDE_CRVUSD: {
    address: '0x3b037329Ff77B5863e6a3c844AD2a7506ABe5706',
    name: 'USDe/crvUSD',
    collateralSymbol: 'USDe',
    underlyingPoolId: undefined,
  },
  PAIR_CURVELEND_WBTC_CRVUSD: {
    address: '0x2d8ecd48b58e53972dBC54d8d0414002B41Abc9D',
    name: 'WBTC/crvUSD',
    collateralSymbol: 'WBTC',
    underlyingPoolId: undefined,
  },
  PAIR_CURVELEND_WETH_CRVUSD: {
    address: '0xCF1deb0570c2f7dEe8C07A7e5FA2bd4b2B96520D',
    name: 'WETH/crvUSD',
    collateralSymbol: 'WETH',
    underlyingPoolId: undefined,
  },
  PAIR_CURVELEND_WSTETH_CRVUSD: {
    address: '0x4A7c64932d1ef0b4a2d430ea10184e3B87095E33',
    name: 'wstETH/crvUSD',
    collateralSymbol: 'wstETH',
    underlyingPoolId: undefined,
  },
  PAIR_CURVELEND_SREUSD_CRVUSD: {
    address: '0xC32B0Cf36e06c790A568667A17DE80cba95A5Aad',
    name: 'sreUSD/crvUSD',
    collateralSymbol: 'sreUSD',
    underlyingPoolId: undefined,
  },
};

// Get all pair addresses as lowercase array for SQL queries
export function getAllPairAddresses(): string[] {
  return Object.values(PAIRS).map(p => p.address.toLowerCase());
}

// Get pair config by address (case-insensitive)
export function getPairByAddress(address: string): PairConfig | undefined {
  const lowerAddress = address.toLowerCase();
  return Object.values(PAIRS).find(p => p.address.toLowerCase() === lowerAddress);
}

// =============================================================================
// EVENT SIGNATURES - PAIR EVENTS
// =============================================================================

export const PAIR_EVENT_SIGNATURES = {
  AddInterest: 'AddInterest(uint256,uint256)',
  UpdateRate: 'UpdateRate(uint256,uint128,uint256,uint128)',
  Redeemed: 'Redeemed(address,uint256,uint256,uint256,uint256)',
  // Collateral events
  AddCollateral: 'AddCollateral(address,address,uint256)',
  RemoveCollateral: 'RemoveCollateral(address,uint256,address,address)',
  // Borrow events
  Borrow: 'Borrow(address,address,uint256,uint256)',
  Repay: 'Repay(address,address,uint256,uint256)',
};

// =============================================================================
// EVENT SIGNATURES - EMISSIONS CONTROLLER EVENTS
// =============================================================================

export const EMISSIONS_EVENT_SIGNATURES = {
  EmissionsRateUpdated: 'EmissionsRateUpdated(uint256,uint256)',
  EmissionsScheduleSet: 'EmissionsScheduleSet(uint256[],uint256,uint256)',
  ReceiverWeightsSet: 'ReceiverWeightsSet(uint256[],uint256[])',
  ReceiverAdded: 'ReceiverAdded(uint256,address)',
  ReceiverActivated: 'ReceiverActivated(uint256)',
  ReceiverDeactivated: 'ReceiverDeactivated(uint256)',
  EmissionsAllocated: 'EmissionsAllocated(address,uint256,bool,uint256)',
};

// =============================================================================
// EVENT SIGNATURES - RSUP TOKEN EVENTS
// =============================================================================

export const RSUP_EVENT_SIGNATURES = {
  Transfer: 'Transfer(address,address,uint256)',
};

// =============================================================================
// COMPUTE TOPIC HASHES
// =============================================================================

export const TOPICS = {
  // Pair events
  AddInterest: ethers.id(PAIR_EVENT_SIGNATURES.AddInterest),
  UpdateRate: ethers.id(PAIR_EVENT_SIGNATURES.UpdateRate),
  Redeemed: ethers.id(PAIR_EVENT_SIGNATURES.Redeemed),
  AddCollateral: ethers.id(PAIR_EVENT_SIGNATURES.AddCollateral),
  RemoveCollateral: ethers.id(PAIR_EVENT_SIGNATURES.RemoveCollateral),
  Borrow: ethers.id(PAIR_EVENT_SIGNATURES.Borrow),
  Repay: ethers.id(PAIR_EVENT_SIGNATURES.Repay),
  // Emissions events
  EmissionsRateUpdated: ethers.id(EMISSIONS_EVENT_SIGNATURES.EmissionsRateUpdated),
  EmissionsScheduleSet: ethers.id(EMISSIONS_EVENT_SIGNATURES.EmissionsScheduleSet),
  ReceiverWeightsSet: ethers.id(EMISSIONS_EVENT_SIGNATURES.ReceiverWeightsSet),
  ReceiverAdded: ethers.id(EMISSIONS_EVENT_SIGNATURES.ReceiverAdded),
  ReceiverActivated: ethers.id(EMISSIONS_EVENT_SIGNATURES.ReceiverActivated),
  ReceiverDeactivated: ethers.id(EMISSIONS_EVENT_SIGNATURES.ReceiverDeactivated),
  EmissionsAllocated: ethers.id(EMISSIONS_EVENT_SIGNATURES.EmissionsAllocated),
  // RSUP token events
  Transfer: ethers.id(RSUP_EVENT_SIGNATURES.Transfer),
};

// =============================================================================
// EVENT ABIs FOR DECODING
// =============================================================================

export const EVENT_ABIS = {
  // Pair events
  AddInterest: ['event AddInterest(uint256 interestEarned, uint256 rate)'],
  UpdateRate: ['event UpdateRate(uint256 oldRatePerSec, uint128 oldShares, uint256 newRatePerSec, uint128 newShares)'],
  Redeemed: ['event Redeemed(address indexed _caller, uint256 _amount, uint256 _collateralFreed, uint256 _protocolFee, uint256 _debtReduction)'],
  AddCollateral: ['event AddCollateral(address indexed sender, address indexed borrower, uint256 collateralAmount)'],
  RemoveCollateral: ['event RemoveCollateral(address indexed sender, uint256 collateralAmount, address indexed receiver, address indexed borrower)'],
  Borrow: ['event Borrow(address indexed borrower, address indexed receiver, uint256 borrowAmount, uint256 sharesAdded)'],
  Repay: ['event Repay(address indexed payer, address indexed borrower, uint256 amountToRepay, uint256 shares)'],
  // Emissions events
  EmissionsRateUpdated: ['event EmissionsRateUpdated(uint256 indexed epoch, uint256 rate)'],
  EmissionsScheduleSet: ['event EmissionsScheduleSet(uint256[] rates, uint256 epochsPer, uint256 tailRate)'],
  ReceiverWeightsSet: ['event ReceiverWeightsSet(uint256[] receiverIds, uint256[] weights)'],
  ReceiverAdded: ['event ReceiverAdded(uint256 indexed id, address indexed receiver)'],
  ReceiverActivated: ['event ReceiverActivated(uint256 indexed id)'],
  ReceiverDeactivated: ['event ReceiverDeactivated(uint256 indexed id)'],
  EmissionsAllocated: ['event EmissionsAllocated(address indexed receiver, uint256 indexed epoch, bool indexed unallocated, uint256 amount)'],
  // RSUP token events
  Transfer: ['event Transfer(address indexed from, address indexed to, uint256 value)'],
};

// =============================================================================
// EVENT INTERFACES FOR DECODING
// =============================================================================

export const eventInterfaces = {
  AddInterest: new ethers.Interface(EVENT_ABIS.AddInterest),
  UpdateRate: new ethers.Interface(EVENT_ABIS.UpdateRate),
  Redeemed: new ethers.Interface(EVENT_ABIS.Redeemed),
  AddCollateral: new ethers.Interface(EVENT_ABIS.AddCollateral),
  RemoveCollateral: new ethers.Interface(EVENT_ABIS.RemoveCollateral),
  Borrow: new ethers.Interface(EVENT_ABIS.Borrow),
  Repay: new ethers.Interface(EVENT_ABIS.Repay),
  EmissionsRateUpdated: new ethers.Interface(EVENT_ABIS.EmissionsRateUpdated),
  EmissionsScheduleSet: new ethers.Interface(EVENT_ABIS.EmissionsScheduleSet),
  ReceiverWeightsSet: new ethers.Interface(EVENT_ABIS.ReceiverWeightsSet),
  ReceiverAdded: new ethers.Interface(EVENT_ABIS.ReceiverAdded),
  ReceiverActivated: new ethers.Interface(EVENT_ABIS.ReceiverActivated),
  ReceiverDeactivated: new ethers.Interface(EVENT_ABIS.ReceiverDeactivated),
  EmissionsAllocated: new ethers.Interface(EVENT_ABIS.EmissionsAllocated),
  Transfer: new ethers.Interface(EVENT_ABIS.Transfer),
};

// =============================================================================
// CONSTANTS
// =============================================================================

// Default max leverage for Resupply pairs (can be refined per pair)
export const DEFAULT_MAX_LEVERAGE = 13.3;

// Rate precision (Resupply uses 1e18 for rates)
export const RATE_PRECISION = BigInt(10 ** 18);

// Seconds per year for APY calculations
export const SECONDS_PER_YEAR = 365.25 * 24 * 60 * 60;

// BPS precision (10000 = 100%)
export const BPS_PRECISION = 10000;

// Zero address for detecting mints
export const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000';
