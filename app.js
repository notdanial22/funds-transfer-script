require('dotenv').config()
const { ethers } = require('ethers')
const TelegramBot = require('node-telegram-bot-api')

// Configuration
const config = {
  // Network - BSC Testnet
  RPC_URL:
    process.env.RPC_URL || 'https://data-seed-prebsc-1-s1.binance.org:8545',
  CHAIN_ID: 97, // BSC Testnet
  EXPLORER_URL: 'https://testnet.bscscan.com',

  // Wallets
  PRIVATE_KEYS: process.env.PRIVATE_KEYS
    ? process.env.PRIVATE_KEYS.split(',').map((k) => k.trim())
    : [],
  SAFE_WALLET_ADDRESS: process.env.SAFE_WALLET_ADDRESS,

  // Contract addresses
  CONTRACT_ADDRESS: process.env.CONTRACT_ADDRESS,
  TOKEN_ADDRESS: process.env.TOKEN_ADDRESS,

  // Telegram
  TELEGRAM_BOT_TOKEN: process.env.TELEGRAM_BOT_TOKEN,
  TELEGRAM_CHAT_ID: process.env.TELEGRAM_CHAT_ID,

  // Settings
  CHECK_INTERVAL: (parseInt(process.env.CHECK_INTERVAL_MINUTES) || 1) * 60 * 1000,
  MIN_WITHDRAW_USD: 1, // Minimum $1 to withdraw
  MIN_GAS_BALANCE: ethers.parseEther('0.005'), // Minimum native balance to attempt withdrawal

  // Gas settings
  GAS_PRICE: ethers.parseUnits('15', 'gwei'), // Increased for faster confirmation
  GAS_LIMIT_WITHDRAW: 500000,
  GAS_LIMIT_TRANSFER: 100000,
}

// Contract ABIs
const CONTRACT_ABI = [
  'function getUserClaimableAmounts(address) view returns (uint256 availableBalance, uint256 roiClaimable, uint256 refClaimable, uint256 treeClaimable)',
  'function getUserRewardTotals(address) view returns (uint256 totalReferralEarned, uint256 totalTreeEarned, uint256 totalRewardsEarned, uint256 referralWithdrawn, uint256 treeWithdrawn, uint256 availableReferral, uint256 availableTree)',
  'function withdrawTimers(address) view returns (uint256 lastRoiWithdrawTime, uint256 lastReferralWithdrawTime)',
  'function roiWithdrawCooldown() view returns (uint256)',
  'function referralWithdrawCooldown() view returns (uint256)',
  'function roiWithdrawPaused() view returns (bool)',
  'function referralWithdrawPaused() view returns (bool)',
  'function withdrawRoi(uint256 amount) external',
  'function withdrawReferral(uint256 amount) external',
  'function users(address) view returns (bool exists, address parent, address left, address right, address referrer, uint256 directsCount, bool blocked, uint256 totalDepositedUsd, uint256 totalWithdrawn, uint256 totalWithdrawnFromRoi, uint256 totalWithdrawnFromRewards, bool hasFirstDeposit, uint256 totalPayments, uint32 teamsize)',
]

const ERC20_ABI = [
  'function balanceOf(address) view returns (uint256)',
  'function transfer(address to, uint256 amount) external returns (bool)',
  'function NAME() view returns (string)',
  'function SYMBOL() view returns (string)',
  'function DECIMALS() view returns (uint8)',
]

class WalletMonitor {
  constructor(wallet, index, provider, contract, token, telegram) {
    this.wallet = wallet
    this.index = index
    this.address = wallet.address
    this.provider = provider
    this.contract = contract.connect(wallet)
    this.token = token.connect(wallet)
    this.telegram = telegram

    this.stats = {
      totalWithdrawals: 0,
      totalAmountSecured: 0,
      lastWithdrawTime: null,
    }
  }

  async safeSendMessage(text, options = {}) {
    try {
      return await this.telegram.sendMessage(config.TELEGRAM_CHAT_ID, text, options)
    } catch (error) {
      console.error(`⚠️ Telegram notification failed for [Wallet ${this.index}]:`, error.message)
      return null
    }
  }

  async checkAndWithdraw() {
    try {
      console.log(`\n[Wallet ${this.index}] ${this.address}`)

      // Check if user exists in contract
      const userData = await this.contract.users(this.address)
      if (!userData[0]) {
        console.log(`⏭️  User not registered in contract, skipping...`)
        return { roi: 0, rewards: 0, withdrawn: false }
      }

      if (userData[6]) {
        console.log(`🚫 Account is blocked, skipping...`)
        return { roi: 0, rewards: 0, withdrawn: false }
      }

      // 1. Check Native Gas Balance first
      const nativeBalance = await this.provider.getBalance(this.address)
      const hasEnoughGas = nativeBalance >= config.MIN_GAS_BALANCE

      // Get all claimable amounts in one call
      const [availableTokenBal, roiClaimable, refClaimable, treeClaimable] = 
        await this.contract.getUserClaimableAmounts(this.address)

      // Get current time
      const currentTime = Math.floor(Date.now() / 1000)

      // Check cooldowns
      const [lastRoiTime, lastReferralTime] =
        await this.contract.withdrawTimers(this.address)
      const roiCooldown = await this.contract.roiWithdrawCooldown()
      const referralCooldown = await this.contract.referralWithdrawCooldown()

      const roiCooldownRemaining = Math.max(
        0,
        Number(lastRoiTime) + Number(roiCooldown) - currentTime
      )
      const referralCooldownRemaining = Math.max(
        0,
        Number(lastReferralTime) + Number(referralCooldown) - currentTime
      )

      // Check pause status
      const roiPaused = await this.contract.roiWithdrawPaused()
      const referralPaused = await this.contract.referralWithdrawPaused()

      // ROI Logic
      const roiUSD = parseFloat(ethers.formatEther(roiClaimable))
      console.log(
        `💰 ROI: $${roiUSD.toFixed(2)} ${
          roiCooldownRemaining > 0
            ? `(⏰ ${this.formatTime(roiCooldownRemaining)})`
            : roiPaused ? '⏸️ PAUSED' : '✅'
        }`
      )

      // Rewards Logic (Referral + Tree)
      const totalRewards = refClaimable + treeClaimable
      const rewardsUSD = parseFloat(ethers.formatEther(totalRewards))
      console.log(
        `🎁 Rewards: $${rewardsUSD.toFixed(2)} (Ref: $${parseFloat(ethers.formatEther(refClaimable)).toFixed(2)}, Tree: $${parseFloat(ethers.formatEther(treeClaimable)).toFixed(2)}) ${
          referralCooldownRemaining > 0
            ? `(⏰ ${this.formatTime(referralCooldownRemaining)})`
            : referralPaused ? '⏸️ PAUSED' : '✅'
        }`
      )

      let totalWithdrawnUSD = 0;
      let withdrawalResults = [];

      // If gas is low, we only report, NO withdrawal
      if (!hasEnoughGas) {
        console.log(`⚠️ Low gas balance (${ethers.formatEther(nativeBalance)}). Skipping withdrawals.`)
        if (roiUSD >= config.MIN_WITHDRAW_USD || rewardsUSD >= config.MIN_WITHDRAW_USD) {
           let alertMsg = `⚠️ <b>[Wallet ${this.index}] INSUFFICIENT GAS</b>\n\n`
           alertMsg += `📍 <code>${this.address}</code>\n`
           alertMsg += `⛽ Balance: ${parseFloat(ethers.formatEther(nativeBalance)).toFixed(4)} Native\n\n`
           alertMsg += `<b>Pending Funds:</b>\n`
           if (roiUSD >= config.MIN_WITHDRAW_USD) alertMsg += `💰 ROI: $${roiUSD.toFixed(2)}\n`
           if (rewardsUSD >= config.MIN_WITHDRAW_USD) alertMsg += `🎁 Rewards: $${rewardsUSD.toFixed(2)}\n`
           alertMsg += `\n❌ <i>Withdrawals skipped until gas is added.</i>`
           await this.safeSendMessage(alertMsg, { parse_mode: 'HTML' })
        }
        return { roi: roiUSD, rewards: rewardsUSD, withdrawnUSD: 0, error: 'Low Gas' }
      }

      // Try to withdraw ROI
      if (!roiPaused && roiCooldownRemaining === 0 && roiUSD >= config.MIN_WITHDRAW_USD) {
        console.log(`🚀 Withdrawing ROI: $${roiUSD.toFixed(2)}`)
        const success = await this.withdrawOnly('ROI', roiClaimable)
        if (success) {
          totalWithdrawnUSD += roiUSD
          withdrawalResults.push(`✅ ROI: $${roiUSD.toFixed(2)}`)
        } else {
          withdrawalResults.push(`❌ ROI: $${roiUSD.toFixed(2)} (Failed)`)
        }
      }

      // Try to withdraw Rewards (Referral + Tree combined)
      if (!referralPaused && referralCooldownRemaining === 0 && rewardsUSD >= config.MIN_WITHDRAW_USD) {
        console.log(`🚀 Withdrawing Rewards: $${rewardsUSD.toFixed(2)}`)
        const success = await this.withdrawOnly('Referral', totalRewards)
        if (success) {
          totalWithdrawnUSD += rewardsUSD
          withdrawalResults.push(`✅ Rewards: $${rewardsUSD.toFixed(2)}`)
        } else {
          withdrawalResults.push(`❌ Rewards: $${rewardsUSD.toFixed(2)} (Failed)`)
        }
      }

      // If we attempted any withdrawals, wait briefly for balance update and transfer everything
      if (withdrawalResults.length > 0) {
        console.log(`⏳ Waiting for balances to settle (5s)...`)
        await this.sleep(5000) // Reduced from 10s to 5s for speed
      }

      // Always check and transfer ANY existing balance in the wallet
      const transferSuccess = await this.transferExistingBalance(totalWithdrawnUSD)
      
      // Final comprehensive Telegram message
      if (withdrawalResults.length > 0 || transferSuccess) {
        let finalMessage = `🔔 <b>[Wallet ${this.index}] Update</b>\n\n`
        if (withdrawalResults.length > 0) {
          finalMessage += `<b>Withdrawals:</b>\n${withdrawalResults.join('\n')}\n\n`
        }
        if (transferSuccess) {
          finalMessage += `💰 <b>Secured successfully to Safe Wallet!</b>`
        }
        await this.safeSendMessage(finalMessage, { parse_mode: 'HTML' })
      }

      return { roi: roiUSD, rewards: rewardsUSD, withdrawnUSD: totalWithdrawnUSD }
    } catch (error) {
      console.error(`❌ [Wallet ${this.index}] Error:`, error.message)
      return { roi: 0, rewards: 0, withdrawnUSD: 0, error: error.message }
    }
  }

  async withdrawOnly(type, amount) {
    try {
      let tx
      if (type === 'ROI') {
        tx = await this.contract.withdrawRoi(amount, {
          gasPrice: config.GAS_PRICE,
          gasLimit: config.GAS_LIMIT_WITHDRAW,
        })
      } else {
        tx = await this.contract.withdrawReferral(amount, {
          gasPrice: config.GAS_PRICE,
          gasLimit: config.GAS_LIMIT_WITHDRAW,
        })
      }

      console.log(`📋 [${type}] TX: ${tx.hash}`)
      const explorerUrl = `${config.EXPLORER_URL}/tx/${tx.hash}`

      const receipt = await tx.wait()
      console.log(`✅ [${type}] Confirmed in block ${receipt.blockNumber}`)
      return true
    } catch (error) {
      console.error(`❌ [${type}] Withdraw error:`, error.message)
      return false
    }
  }

  async transferTokens(expectedUSD = null) {
    try {
      const tokenBalance = await this.token.balanceOf(this.address)

      if (tokenBalance > 0n) {
        const decimals = await this.token.DECIMALS()
        const symbol = await this.token.SYMBOL()
        const balanceFormatted = ethers.formatUnits(tokenBalance, decimals)

        console.log(`💸 Transfer check: Found ${balanceFormatted} ${symbol} in ${this.address}`)
        console.log(`🎯 Target safe wallet: ${config.SAFE_WALLET_ADDRESS}`)

        const transferTx = await this.token.transfer(
          config.SAFE_WALLET_ADDRESS,
          tokenBalance,
          {
            gasPrice: config.GAS_PRICE,
            gasLimit: config.GAS_LIMIT_TRANSFER,
          }
        )

        const receipt = await transferTx.wait()
        console.log(`✅ Transfer confirmed!`)

        this.stats.totalWithdrawals++
        this.stats.totalAmountSecured +=
          expectedUSD || parseFloat(balanceFormatted)
        this.stats.lastWithdrawTime = new Date().toISOString()

        const explorerUrl = `${config.EXPLORER_URL}/tx/${transferTx.hash}`
        return true
      }
      return false
    } catch (error) {
      console.error('❌ Transfer error:', error.message)
      return false
    }
  }

  async transferExistingBalance(withdrawnUSD = 0) {
    try {
      const tokenBalance = await this.token.balanceOf(this.address)
      
      if (tokenBalance > 0n) {
        const decimals = await this.token.DECIMALS()
        const balanceFormatted = parseFloat(
          ethers.formatUnits(tokenBalance, decimals)
        )

        // Only transfer if it meets the minimum threshold OR if it's from a fresh withdrawal
        if (balanceFormatted >= config.MIN_WITHDRAW_USD || withdrawnUSD > 0) {
          if (withdrawnUSD > 0) {
             console.log(`💰 Transferring freshly withdrawn funds: ${balanceFormatted.toFixed(2)}`)
          } else {
             console.log(`💰 Found existing balance: ${balanceFormatted.toFixed(2)}`)
          }
          return await this.transferTokens(withdrawnUSD || balanceFormatted)
        } else {
          console.log(`ℹ️  Balance ($${balanceFormatted.toFixed(2)}) below minimum ($${config.MIN_WITHDRAW_USD})`)
        }
      }
      return false
    } catch (error) {
      console.error('❌ Existing balance check error:', error.message)
      return false
    }
  }

  formatTime(seconds) {
    const hours = Math.floor(seconds / 3600)
    const minutes = Math.floor((seconds % 3600) / 60)
    const secs = seconds % 60

    if (hours > 0) return `${hours}h ${minutes}m`
    if (minutes > 0) return `${minutes}m ${secs}s`
    return `${secs}s`
  }

  sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms))
  }
}

class AutoWithdrawBot {
  constructor() {
    this.provider = new ethers.JsonRpcProvider(config.RPC_URL)
    this.telegram = new TelegramBot(config.TELEGRAM_BOT_TOKEN, {
      polling: false,
    })

    // Create base contracts (not connected to wallet yet)
    this.contract = new ethers.Contract(
      config.CONTRACT_ADDRESS,
      CONTRACT_ABI,
      this.provider
    )
    this.token = new ethers.Contract(
      config.TOKEN_ADDRESS,
      ERC20_ABI,
      this.provider
    )

    this.walletMonitors = []
    this.stats = {
      startTime: Date.now(),
      totalChecks: 0,
    }
  }

  async safeSendMessage(text, options = {}) {
    try {
      return await this.telegram.sendMessage(config.TELEGRAM_CHAT_ID, text, options)
    } catch (error) {
      console.error('⚠️ Telegram notification failed:', error.message)
      return null
    }
  }

  async initialize() {
    try {
      console.log('🔧 Initializing wallets...\n')

      // Debug: Check if contract has code
      console.log('🔍 Checking TOKEN_ADDRESS:', config.TOKEN_ADDRESS)
      const code = await this.provider.getCode(config.TOKEN_ADDRESS)
      console.log('Contract code length:', code.length)
      if (code === '0x') {
        throw new Error(
          '❌ TOKEN_ADDRESS has no contract code! Check your address.'
        )
      }

      console.log('🔍 Checking CONTRACT_ADDRESS:', config.CONTRACT_ADDRESS)
      const contractCode = await this.provider.getCode(config.CONTRACT_ADDRESS)
      if (contractCode === '0x') {
        throw new Error(
          '❌ CONTRACT_ADDRESS has no contract code! Check your address.'
        )
      }

      // Get token info
      const symbol = "XRP"
      const decimals = 18

      // Use Private Keys directly
      console.log(`📍 Initializing ${config.PRIVATE_KEYS.length} wallet(s) from private keys...`)

      for (let i = 0; i < config.PRIVATE_KEYS.length; i++) {
        try {
          const wallet = new ethers.Wallet(config.PRIVATE_KEYS[i], this.provider)
          console.log(`Wallet ${i}: ${wallet.address}`)
          this.walletMonitors.push(
            new WalletMonitor(
              wallet,
              i,
              this.provider,
              this.contract,
              this.token,
              this.telegram
            )
          )
        } catch (err) {
          console.error(`❌ Failed to load private key at index ${i}:`, err.message)
        }
      }

      if (this.walletMonitors.length === 0) {
        throw new Error('No wallets configured! Please set PRIVATE_KEYS in environment variables.')
      }

      console.log(`\n✅ Monitoring ${this.walletMonitors.length} wallet(s)\n`)

      // Send startup message
      const walletList = this.walletMonitors
        .map((w, i) => `${i + 1}. <code>${w.address}</code>`)
        .join('\n')

      await this.safeSendMessage(
        `🚀 <b>Auto-Withdraw Bot Started!</b>\n\n` +
          `💎 <b>Token:</b> ${symbol}\n` +
          `🔗 <b>Network:</b> BSC Testnet\n` +
          `⏰ <b>Interval:</b> 5 minutes\n` +
          `💵 <b>Min Withdraw:</b> $${config.MIN_WITHDRAW_USD}\n\n` +
          `<b>Monitoring ${this.walletMonitors.length} wallet(s):</b>\n${walletList}\n\n` +
          `🎯 <b>Safe Wallet:</b>\n<code>${config.SAFE_WALLET_ADDRESS}</code>\n\n` +
          `✅ Bot is now active...`,
        { parse_mode: 'HTML' }
      )
    } catch (error) {
      console.error('❌ Initialization error:', error.message)
      throw error
    }
  }

  async checkAllWallets() {
    try {
      this.stats.totalChecks++
      const timestamp = new Date().toISOString()
      console.log(`\n${'='.repeat(60)}`)
      console.log(`[${timestamp}] Check #${this.stats.totalChecks}`)
      console.log('='.repeat(60))

      // Process all wallets in PARALLEL for speed
      const results = await Promise.all(
        this.walletMonitors.map(async (monitor) => {
          const result = await monitor.checkAndWithdraw()
          return { monitor, result }
        })
      )

      // Send summary if any activity or every hour
      if (
        this.stats.totalChecks % 12 === 0 ||
        results.some((r) => r.result.withdrawn)
      ) {
        await this.sendSummary(results)
      }
    } catch (error) {
      console.error('❌ Check cycle error:', error.message)
    }
  }

  async sendSummary(results) {
    const uptime = Math.floor((Date.now() - this.stats.startTime) / 1000 / 60)

    let summary = `📊 <b>Status Update</b>\n\n`
    summary += `⏱️ Uptime: ${Math.floor(uptime / 60)}h ${uptime % 60}m\n`
    summary += `🔢 Checks: ${this.stats.totalChecks}\n\n`

    for (const { monitor, result } of results) {
      const totalSecured = monitor.stats.totalAmountSecured
      const totalWithdrawals = monitor.stats.totalWithdrawals

      summary += `<b>Wallet ${monitor.index}:</b>\n`
      summary += `💰 ROI: $${result.roi?.toFixed(2) || '0.00'}\n`
      summary += `🎁 Rewards: $${result.rewards?.toFixed(2) || '0.00'}\n`
      summary += `✅ Secured: $${totalSecured.toFixed(
        2
      )} (${totalWithdrawals}x)\n`
      if (result.error) summary += `❌ Error: ${result.error}\n`
      summary += `\n`
    }

    await this.safeSendMessage(summary, {
      parse_mode: 'HTML',
    })
  }

  async start() {
    console.log('🚀 Auto-Withdraw Bot Starting...\n')

    await this.initialize()

    console.log('\n⏰ Running first check...\n')
    await this.checkAllWallets()

    console.log(`\n✅ Bot active. Next check in 5 minutes.\n`)
    setInterval(() => this.checkAllWallets(), config.CHECK_INTERVAL)
  }
}

// Start
;(async () => {
  try {
    const bot = new AutoWithdrawBot()
    await bot.start()
  } catch (error) {
    console.error('💥 Fatal error:', error)
    process.exit(1)
  }
})()

process.on('SIGINT', () => {
  console.log('\n\n👋 Shutting down...')
  process.exit(0)
})
