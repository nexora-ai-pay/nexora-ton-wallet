# Nexora Custom TON Wallet — starter

This is the first PWA shell, not a completed wallet. It deliberately does not accept or store a recovery phrase yet.

## Verified configuration
- Wallet contract: V3R2
- Workchain: 0
- Derivation path: `m/44'/607'/0'/0'`
- Wallet ID: `698983191`
- Target address: `UQBWZ2QNCZPOo0JKs430gNMT5RMi91B2S2NRopumbuJrQHBC`
- Requested transaction batch size: 4 messages

## Run locally
```bash
npm install
npm run dev
```

## Security and completion gates
Before mainnet use, implement local-only key derivation, encrypted-at-rest storage, explicit transaction review, TON Connect v2 wallet-side protocol (including bridge transport/session crypto), and real testnet tests. Do not claim TON Connect compatibility until the wallet passes the official TON Connect testing flow and its wallets-list entry is accepted.
