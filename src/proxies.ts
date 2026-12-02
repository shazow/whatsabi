/**
 * @module proxies
 * This module contains code to resolve a variety of types of proxies.
 *
 * The resolvers are detected and configured by whatsabi.autoload(...).
 *
 * If you already know which proxy it is and how it's configured, then the resolvers could be used manually too.
 *
 * @example
 * Using WhatsABI to only resolve proxies with a known bytecode:
 * ```ts
 * const address = "0x...";
 *
 * // Skip this and use the regular `provider` if you don't already have the bytecode or don't care about saving an RPC call. :)
 * const bytecode = "0x..."; // Already loaded from somewhere
 * const cachedCodeProvider = whatsabi.providers.WithCachedCode(provider, {
 *   [address]: bytecode,
 * });
 *
 * const result = whatsabi.autoload(address, {
 *   provider: cachedCodeProvider,
 *   abiLoader: false, // Skip ABI loaders
 *   signatureLookup: false, // Skip looking up selector signatures
 * })
 *
 * if (result.address !== address) console.log(`Resolved proxy: ${address} -> ${result.address}`);
 * if (result.proxies.length > 0) console.log("Proxies detected:", result.proxies);
 * // Note that some proxies can only be resolved relative to a selector, like DiamondProxy. These will need to be resolved manually via result.proxies.
 * ```
 *
 * @example
 * Resolve a DiamondProxy:
 * ```ts
 * // Let's say we have a result with a DiamondProxy in it, from the above example
 * const resolver = result.proxies[0] as whatsabi.proxies.DiamondProxyResolver;
 * 
 * // DiamondProxies have different contracts mapped relative to the selector,
 * // so we must resolve them against a selector.
 * const selector = "0x6e9960c3";  // function getAdmin() returns (address)
 *
 * const implementationAddress = await resolver.resolve(provider, address, selector);
 * ```
 *
 * @example
 * Get all facets and selectors for a DiamondProxy:
 * ```ts
 * // Let's say we have a result with a DiamondProxy in it, from the above example
 * const diamondResolver = result.proxies[0] as DiamondProxyResolver;
 * const facets = await diamondResolver.facets(provider, address); // All possible address -> selector[] mappings
 * ```
 */
import * as Address from 'ox/Address';

import type { StorageProvider, CallProvider } from "./providers.js";
import { addSlotOffset, readArray, joinSlot } from "./slots.js";

export interface ProxyResolver {
    readonly name: string;
    resolve(provider: StorageProvider|CallProvider, address: string, selector?: string): Promise<string>
    toString(): string,
}


// Some helpers:

const _zeroAddress = "0x0000000000000000000000000000000000000000";

// Convert 32 byte hex to a 20 byte hex address
function addressFromPadded(data:string): string {
    return "0x" + wordFrom(data).slice(-40);
}


// Resolvers:

export class BaseProxyResolver {
    name: string;

    constructor(name?: string) {
        this.name = name || this.constructor.name;
    }

    toString(): string {
        return this.name;
    }
}

export class GnosisSafeProxyResolver extends BaseProxyResolver implements ProxyResolver {
    async resolve(provider: StorageProvider, address: string): Promise<string> {
        const slotPosition = 0; // masterCopy() is always first slot
        return addressFromPadded(await provider.getStorageAt(address, slotPosition));
    }
}

// 2016-era upgradeable proxy by Nick Johnson
// https://gist.github.com/Arachnid/4ca9da48d51e23e5cfe0f0e14dd6318f
export class LegacyUpgradeableProxyResolver extends BaseProxyResolver implements ProxyResolver {
    async resolve(provider: StorageProvider, address: string): Promise<string> {
        const slotPosition = 1; // // _dist is in the second slot
        return addressFromPadded(await provider.getStorageAt(address, slotPosition));
    }
}

const EIP1967FallbackSelectors = [
    "0x5c60da1b", // implementation()
    "0xda525716", // childImplementation()
    "0xa619486e", // masterCopy()
    "0xbb82aa5e", // comptrollerImplementation()
];

export class EIP1967ProxyResolver extends BaseProxyResolver implements ProxyResolver {
    override name = "EIP1967Proxy";

    async resolve(provider: StorageProvider & CallProvider, address: string): Promise<string> {
        // Is there an implementation defined?
        const implAddr = addressFromPadded(await provider.getStorageAt(address, slots.EIP1967_IMPL));
        if (implAddr !== _zeroAddress) {
            return implAddr;
        }

        // Gotta find the fallback...
        const fallbackAddr = addressFromPadded(await provider.getStorageAt(address, slots.EIP1967_BEACON));
        if (fallbackAddr === _zeroAddress) {
            return _zeroAddress;
        }

        // Possible optimizations for the future:
        // 1. We could getCode and finding the correct selector using disasm, but maybe not worth it with small number of calls.
        // 2. We could use multicall3 (if available)
        for (const selector of EIP1967FallbackSelectors) {
            try {
                const addr = addressFromPadded(await provider.call({
                    to: fallbackAddr,
                    data: selector,
                }));
                if (addr !== _zeroAddress) return addr;
            } catch (e: any) {
                if (e.toString().includes("revert")) continue;
                throw e;
            }
        }
        return _zeroAddress;
    }
}

const diamondSelectors = [
    "0xcdffacc6", // Diamond Loupe uses selector "0xcdffacc6": facetAddress(bytes4 _functionSelector)
    "0x0d741577", // Some implementations (OpenZeppelin) use selector "0x0d741577": implementation(bytes4 func)
];

// ERC2535 - Diamond/Facet Proxy
export class DiamondProxyResolver extends BaseProxyResolver implements ProxyResolver {
    override name = "DiamondProxy";
    readonly storageSlot : string;

    // Maximum number of continuous readArray getStorageAt ops to request, otherwise throw StorageReadError.
    // This is useful to find incorrect slot detection.
    readArrayLimit: number = 256;

    constructor(name: string, overrideStorageSlot?: string) {
        super(name);
        this.storageSlot = overrideStorageSlot ?? slots.DIAMOND_STORAGE;
    }

    async resolve(provider: StorageProvider & CallProvider, address: string, selector: string): Promise<string> {
        if (!selector) {
            throw "DiamondProxy requires a selector to resolve to a specific facet";
        } else if (selector.startsWith("0x")) {
            selector = selector.slice(2);
        }

        // Selectors are considered "strings and byte arrays" so they're "unpadded data" (ie. end-padded) as opposed to start-padded like addresses etc.
        //
        // ethers.utils.defaultAbiCoder.encode(["bytes4", "bytes32"], ["0x" + selector, slots.DIAMOND_STORAGE])
        // keccak256("0x" + selector.padEnd(64, "0") + slots.DIAMOND_STORAGE.slice(2));
        const facetMappingSlot = joinSlot([selector.padEnd(64, "0"), this.storageSlot]);

        const facet = await provider.getStorageAt(address, facetMappingSlot);

        // It's a struct with a few fields, take the right 20 bytes
        const storageAddr = "0x" + facet.slice(facet.length - 40);
        if (storageAddr !== _zeroAddress) {
            return storageAddr;
        }

        // Try the selectors are a fallback
        for (const facetSelector of diamondSelectors) {
            try {
                const addr = addressFromPadded(await provider.call({
                    to: address,
                    data: facetSelector + selector.padEnd(64, "0"),
                }));
                if (addr !== _zeroAddress) return addr;
            } catch (e: any) {
                if (e.toString().includes("revert")) continue;
                throw e;
            }
        }
        return _zeroAddress;
    }

    // Return the facet-to-selectors mapping
    // Note that this does not respect frozen facet state.
    //
    // config.concurrency is how many facets to read at once. Default 1 reads them one at a time.
    // Raise it with a batching transport (e.g. viem's `http(url, { batch: true })`) to group
    // reads into fewer requests, if your RPC can handle the burst.
    async facets(provider: StorageProvider, address: string, config?: { limit?: number, concurrency?: number }): Promise<Record<string, string[]>> {
        // limit is used to get partial results, mainly for testing
        const limit = config?.limit || 0;
        const concurrency = Math.max(1, config?.concurrency ?? 1);

        // Would be cool if we could read the private facets storage and return known selectors... let's do it!
        //
        // Shoutout to @banteg for sharing the rest of the owl:
        // - https://twitter.com/shazow/status/1693636008179343598
        // - https://gist.github.com/banteg/0cee21909f7c1baedfa6c3d96ffe94f2

        // TODO: Respect frozen facets?
        // let isFrozen = false;
        // if (config && !config.ignoreFrozen) {
        //     const isFrozenOffset = addSlotOffset(storageStart, 3); // isFrozen
        //     const isFrozenWord = await provider.getStorageAt(address, isFrozenOffset);
        //     isFrozen = isFrozenWord.slice(-1) === "1"
        // }
        // ... the rest of the owl :3

        // 1. Read the DiamondStorage.facets array
        //
        // struct DiamondStorage {
        //   mapping(bytes4 => SelectorToFacet) selectorToFacet;
        //   mapping(address => FacetToSelectors) facetToSelectors;
        //   address[] facets;
        //   bool isFrozen;
        // }
        const storageStart = this.storageSlot;

        const facetsOffset = addSlotOffset(storageStart, 2); // Facets live in the 3rd slot (0-indexed)
        const addressWidth = 20; // Addresses are 20 bytes
        const facets = await readArray(provider, address, facetsOffset, addressWidth, this.readArrayLimit);

        // 2. Read FacetToSelectors.selectors[] via facetToSelectors[address].selectors[]
        //
        // struct FacetToSelectors {
        //     bytes4[] selectors;
        //     uint16 facetPosition;
        // }

        const selectorWidth = 4;
        const slot = addSlotOffset(storageStart, 1); // facetToSelector in 2nd slot
        const facetAddresses = facets.map(f => addressFromPadded(f)).slice(0, limit > 0 ? limit : undefined);

        // Each worker takes the next unread facet until none are left
        const selectorsByFacet: string[][] = new Array(facetAddresses.length);
        let next = 0;
        const worker = async () => {
            while (next < facetAddresses.length) {
                const i = next++;
                const facetSelectorsSlot = joinSlot([facetAddresses[i], slot]);
                selectorsByFacet[i] = await readArray(provider, address, facetSelectorsSlot, selectorWidth, this.readArrayLimit);
            }
        };
        await Promise.all(Array.from({ length: Math.min(concurrency, facetAddresses.length) }, worker));

        const facetSelectors : Record<string, string[]> = {};
        facetAddresses.forEach((facet, i) => {
            facetSelectors[Address.checksum(facet)] = selectorsByFacet[i].map(s => "0x" + s);
        });

        return facetSelectors;
    }

    // Return all of the valid selectors that work on this DiamondProxy.
    // Note that this does not respect frozen facet state.
    async selectors(provider: StorageProvider, address: string): Promise<string[]> {
        // Get values from the mapping
        const f = await this.facets(provider, address);
        return Object.values(f).flat();
    }
}

export class ZeppelinOSProxyResolver extends BaseProxyResolver implements ProxyResolver {
    override name = "ZeppelinOSProxy";

    async resolve(provider: StorageProvider, address: string): Promise<string> {
        return addressFromPadded(await provider.getStorageAt(address, slots.ZEPPELINOS_IMPL));
    }
}

export class PROXIABLEProxyResolver extends BaseProxyResolver implements ProxyResolver {
    override name = "PROXIABLEProxy";

    async resolve(provider: StorageProvider, address: string): Promise<string> {
        return addressFromPadded(await provider.getStorageAt(address, slots.PROXIABLE));
    }
}

// https://github.com/maticnetwork/pos-portal/blob/master/contracts/common/Proxy/UpgradableProxy.sol
// Used by the Polygon PoS bridge child tokens. Implementation pointer is stored
// in a Matic-namespaced slot rather than the EIP-1967 one.
export class MaticProxyResolver extends BaseProxyResolver implements ProxyResolver {
    override name = "MaticProxy";

    async resolve(provider: StorageProvider, address: string): Promise<string> {
        return addressFromPadded(await provider.getStorageAt(address, slots.MATIC_IMPL));
    }
}

// https://github.com/0xsequence/wallet-contracts/blob/master/contracts/Wallet.sol
// Implementation pointer is stored in slot keyed on the deployed address.
export class SequenceWalletProxyResolver extends BaseProxyResolver implements ProxyResolver {
    override name = "SequenceWalletProxy";

    async resolve(provider: StorageProvider, address: string): Promise<string> {
        // JSON-RPC quantities require a 0x prefix and no leading zeros.
        const slot = "0x" + BigInt(address).toString(16);
        return addressFromPadded(await provider.getStorageAt(address, slot));
    }
}

// https://github.com/livepeer/protocol/blob/master/contracts/ManagerProxy.sol
// Livepeer's managers sit behind a proxy that has no namespaced slot to match on.
// It stores the Controller in slot 0 and the target's registry key in slot 1, and
// its fallback delegates to controller.getContract(targetContractId).
export class LivepeerManagerProxyResolver extends BaseProxyResolver implements ProxyResolver {
    override name = "LivepeerManagerProxy";

    async resolve(provider: StorageProvider & CallProvider, address: string): Promise<string> {
        const controller = addressFromWord(await provider.getStorageAt(address, 0));
        if (controller === _zeroAddress) return _zeroAddress;

        const targetContractId = wordFrom(await provider.getStorageAt(address, 1));
        const data = "0xe16c7d98" + targetContractId; // getContract(bytes32)

        return addressFromWord(await provider.call({ to: controller, data }));
    }
}

// Providers differ on whether they prefix a storage word, and some drop leading
// zeros. Normalise to a bare 32 byte word before reading an address out of it or
// putting it into calldata: an unprefixed word whose first byte is significant
// loses that byte to a naive slice(2), which silently asks the registry about the
// wrong key.
function wordFrom(data: string): string {
    return (data.startsWith("0x") ? data.slice(2) : data).padStart(64, "0");
}

function addressFromWord(data: string): string {
    return addressFromPadded(wordFrom(data));
}

// The full external surface of a Livepeer ManagerProxy: controller(),
// setController(address) and targetContractId(). Everything else reaches the
// target through the fallback.
export const livepeerManagerProxySelectors = [
    "0xf77c4791", // controller()
    "0x92eefe9b", // setController(address)
    "0x51720b41", // targetContractId()
];

// https://github.com/aragon/aragonOS/blob/v4.4.0/contracts/apps/AppProxyBase.sol
// aragonOS apps sit behind AppProxyUpgradeable or AppProxyPinned. The proxy keeps
// the kernel address and the app id in Aragon-namespaced slots and asks the kernel
// for the app's base contract (AppProxyPinned pins that answer at construction).
// Both variants implement ERC-897, so one implementation() call on the proxy
// returns the right address for either.
export class AragonAppProxyResolver extends BaseProxyResolver implements ProxyResolver {
    override name = "AragonAppProxy";

    async resolve(provider: CallProvider, address: string): Promise<string> {
        return addressFromWord(await provider.call({ to: address, data: aragonAppProxyImplementationSelector }));
    }
}

// ERC-897 implementation(). The apps behind an Aragon proxy (AragonApp) read the
// same kernel slot as the proxy, so the slot alone cannot tell the two apart; the
// proxy's dispatch table carries this selector and the app's does not.
export const aragonAppProxyImplementationSelector = "0x5c60da1b";

// FixedProxyResolver is used when we already know the resolved address
// No additional resolving required
// Example: EIP-1167
export class FixedProxyResolver extends BaseProxyResolver implements ProxyResolver {
    override name = "FixedProxy";
    readonly resolvedAddress : string;

    constructor(name: string, resolvedAddress: string) {
        super(name);
        this.resolvedAddress = resolvedAddress;
    }

    async resolve(provider: StorageProvider, address: string): Promise<string> {
        return this.resolvedAddress;
    }
};


// Lookups:


// BYTE32's representing references to known proxy storage slots.
export const slots : Record<string, string> = {
    // EIP-1967: Proxy Storage Slots
    // bytes32(uint256(keccak256('eip1967.proxy.implementation')) - 1)
    EIP1967_IMPL: "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc",

    // EIP-1967
    // Beacon slot is a fallback if implementation is not set.
    // bytes32(uint256(keccak256('eip1967.proxy.beacon')) - 1)).
    // Beacon fallback has selectors:
    // - implementation()
    // - childImplementation()
    // - masterCopy() in Gnosis Safe
    // - comptrollerImplementation() in Compound
    EIP1967_BEACON: "0xa3f0ad74e5423aebfd80d3ef4346578335a9a72aeaee59ff6cb3582b35133d50",

    // https://github.com/OpenZeppelin/openzeppelin-labs/blob/54ad91472fdd0ac4c34aa97d3a3da45c28245510/initializer_with_sol_editing/contracts/UpgradeabilityProxy.sol
    // bytes32(uint256(keccak256("org.zeppelinos.proxy.implementation")))
    ZEPPELINOS_IMPL: "0x7050c9e0f4ca769c69bd3a8ef740bc37934f8e2c036e5a723fd8ee048ed3f8c3",

    // ERC-1822: Universal Upgradeable Proxy Standard (UUPS)
    // bytes32(uint256(keccak256("PROXIABLE")))
    PROXIABLE: "0xc5f16f0fcc639fa48a6947836d9850f504798523bf8c9a3a87d5876cf622bcf7",

    // Gnosis Safe Proxy Factor 1.1.1
    // Not actually a slot, but there's a PUSH32 to the masterCopy() selector
    // masterCopy value lives in the 0th slot on the contract
    GNOSIS_SAFE_SELECTOR: "0xa619486e00000000000000000000000000000000000000000000000000000000",

    // Diamond Proxy, as used by ZkSync Era contract
    // https://etherscan.io/address/0x32400084c286cf3e17e7b677ea9583e60a000324#code
    // keccak256("diamond.standard.diamond.storage") - 1;
    DIAMOND_STORAGE: "0xc8fcad8db84d3cc18b4c41d551ea0ee66dd599cde068d998e57d5e09332c131b",

    // Same as above but some implementations don't do -1
    DIAMOND_STORAGE_1: "0xc8fcad8db84d3cc18b4c41d551ea0ee66dd599cde068d998e57d5e09332c131c",

    // Polygon (Matic) UpgradableProxy, used by the PoS bridge child tokens
    // https://github.com/maticnetwork/pos-portal/blob/master/contracts/common/Proxy/UpgradableProxy.sol
    // keccak256("matic.network.proxy.implementation")
    MATIC_IMPL: "0xbaab7dbf64751104133af04abc7d9979f0fda3b059a322a8333f533d3f32bf7f",

    // aragonOS AppProxyUpgradeable / AppProxyPinned
    // https://github.com/aragon/aragonOS/blob/v4.4.0/contracts/apps/AppStorage.sol
    // keccak256("aragonOS.appStorage.kernel")
    // The app id sits next to it in keccak256("aragonOS.appStorage.appId"), but the
    // kernel slot is enough to key on.
    ARAGON_KERNEL: "0x4172f0f7d2289153072b0a6ca36959e0cbe2efc3afe50fc81636caa96338137b",

    // EIP-1167 minimal proxy standard
    // Parsed in disasm
}


export const slotResolvers : Record<string, ProxyResolver> = {
    [slots.EIP1967_IMPL]: new EIP1967ProxyResolver("EIP1967Proxy"),
    [slots.EIP1967_BEACON]: new EIP1967ProxyResolver("EIP1967Proxy"),
    [slots.ZEPPELINOS_IMPL]: new ZeppelinOSProxyResolver("ZeppelinOSProxy"),
    [slots.PROXIABLE]: new PROXIABLEProxyResolver("PROXIABLE"),
    [slots.GNOSIS_SAFE_SELECTOR]: new GnosisSafeProxyResolver("GnosisSafeProxy"),
    [slots.DIAMOND_STORAGE]: new DiamondProxyResolver("DiamondProxy"),
    [slots.DIAMOND_STORAGE_1]: new DiamondProxyResolver("DiamondProxy", slots.DIAMOND_STORAGE_1),
    [slots.MATIC_IMPL]: new MaticProxyResolver("MaticProxy"),
    [slots.ARAGON_KERNEL]: new AragonAppProxyResolver("AragonAppProxy"),

    // Not sure why, there's a compiler optimization that adds 1 or 2 to the normal slot?
    // Would love to understand this, if people have ideas
    "0xc8fcad8db84d3cc18b4c41d551ea0ee66dd599cde068d998e57d5e09332c131d": new DiamondProxyResolver("DiamondProxy"),

    // Off-by-one slot version of EIP1967, some examples in the wild who choose to do the -1 at runtime (See issue #178)
    "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbd": new EIP1967ProxyResolver("EIP1967Proxy"),
};


/**
 * Slot pre-images to look for in the data segment, mapped to the resolver for
 * the slot they hash to.
 *
 * Normally a proxy embeds its slot as a PUSH32 constant, and we match that value
 * directly via {@link slotResolvers}. Some proxies instead keep the pre-image
 * string in their data segment and hash it at runtime, so the slot value never
 * appears in the bytecode at all and there is nothing for that scan to match.
 *
 * This happens when the source writes the slot as an expression rather than as a
 * hex literal, and the compiler does not fold it. Polygon's UpgradableProxy is
 * one such contract: it declares the slot as
 * `keccak256("matic.network.proxy.implementation")` and solc 0.6.6 inlines that
 * expression at each use site, so the string ships and the hash is computed on
 * every call.
 *
 * Keys are the hex encoding of the ASCII pre-image, so that the data segment
 * scan in disasm can match them the same way it matches slot values.
 */
export const slotPreimages : Record<string, ProxyResolver> = {
    // "matic.network.proxy.implementation" -> slots.MATIC_IMPL
    "0x6d617469632e6e6574776f726b2e70726f78792e696d706c656d656e746174696f6e": slotResolvers[slots.MATIC_IMPL],
};
