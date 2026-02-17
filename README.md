# Auto-Withdraw Bot 🚀

A high-performance Node.js bot designed to automatically monitor multiple wallets, withdraw ROI/Referral rewards, and secure funds to a safe wallet.

## Features

- **Multi-Reward Support**: Automatically detects and withdraws ROI, Referral, and Tree rewards.
- **Parallel Processing**: Monitors multiple wallets concurrently using direct private keys.
- **Gas Safety Check**: Verifies native gas balance before attempting withdrawals.
- **Fast Execution**: Optimized gas prices (15 gwei) and minimal wait times for "fast and quick" performance.
- **Unified Transfers**: Consolidates all withdrawn funds into a single transfer to a designated safe wallet.
- **Batched Notifications**: Sends 1 summary Telegram message per wallet check to avoid noise.
- **Railway Ready**: Configured for easy deployment and 24/7 operation in the cloud.

## Configuration (.env)

| Variable | Description |
|----------|-------------|
| `RPC_URL` | Blockchain RPC endpoint (BSC/Polygon/etc). |
| `PRIVATE_KEYS` | Comma-separated list of private keys for monitoring. |
| `SAFE_WALLET_ADDRESS` | Address where all withdrawn funds are secured. |
| `CONTRACT_ADDRESS` | Main contract address with reward functions. |
| `TOKEN_ADDRESS` | Token address (e.g., XRP/USDT). |
| `TELEGRAM_BOT_TOKEN` | Token from @BotFather. |
| `TELEGRAM_CHAT_ID` | Your Telegram user/group ID. |
| `CHECK_INTERVAL_MINUTES` | Frequency of checks (default: 1). |

## Setup & Deployment

1. **Local Install**:
   ```bash
   npm install
   node app.js
   ```

2. **Railway Deployment**:
   - Install Railway CLI: `npm i -g @railway/cli`
   - Login: `railway login --browserless`
   - Link project: `railway link`
   - Deploy: `railway up`

## Advanced Logic

- **Min Gas Threshold**: Skips withdrawals if native balance < 0.005 to prevent failed transaction costs.
- **Unified Flow**: `Withdraw ROI` -> `Withdraw Rewards` -> `Transfer All` (5s settle time).
