# Personal Finances

See where your money goes, set budgets, track your net worth (what you own minus what you owe), and keep track of your own credit cards and rewards. Your data is stored on your computer. You don't need to connect a bank to try it.

## Screenshots

These views use the sample data included with the app.

### Overview

![Spending overview with a safe-to-spend summary and spending charts](docs/screenshots/overview.png)

### Transactions

![Transactions list with search and filters](docs/screenshots/transactions.png)

### Cards & Rewards

![Credit card rewards balances and recommendations on which card to use](docs/screenshots/cards.png)

### Budgets

![Monthly budget plan with flex spending targets and progress](docs/screenshots/budgets.png)

### Events

![Trips and events with budgets, spending, and reimbursements](docs/screenshots/events.png)

## Quick Start (Your Computer / Localhost)

1. Open [GitHub Releases](https://github.com/kurtluu/personal-finances/releases/latest) and download the ZIP for the latest release. Unzip it and open the extracted folder. If you already use Git, you can run `git clone https://github.com/kurtluu/personal-finances.git` instead.
2. If you don't have Node.js, download and install the **LTS** version from [nodejs.org](https://nodejs.org). If you just installed it, open a new Terminal or Command Prompt before continuing.
3. Open the app folder in **Terminal** or **Command Prompt** and wait for “Setup complete!”:
   - **Mac or Linux:** Open Terminal, type `cd ` (with a space), drag the extracted folder into the Terminal window, and press Enter. Run `./setup.sh` (if that says “Permission denied,” run `bash setup.sh`).
   - **Windows:** In File Explorer, open the extracted folder and click the address bar. Type `cmd` and press Enter to open Command Prompt in that folder. Run `npm run setup`.
4. In the same window, run `npm start`, then open [http://localhost:3000](http://localhost:3000) in your browser. The app starts with sample data. Leave the window open while you're using the app; press **Ctrl+C** to stop it. Next time, you only need to run `npm start` from the same folder.

## Access From Your Phone (Tailscale)

1. Install [Tailscale](https://tailscale.com) on your computer and phone, and sign in to the same free personal account on both.
2. Leave the app running. On your computer, open a second Terminal or Command Prompt and run `tailscale serve 3000`. If Tailscale asks you to enable HTTPS, follow the link it gives you.
3. Open the private link it prints on your phone. It looks like `https://<your-machine>.<your-tailnet>.ts.net` and is accessible to devices on your private Tailscale network that you allow to connect. Leave the computer and the app running.

**Alternative (Mac/Linux):** If you can't use Tailscale Serve, stop the app and restart it with `HOST=0.0.0.0 npm start`. On your phone, open `http://<your-tailscale-ip>:3000` using the computer's Tailscale IP address. This also makes the app listen on your regular network, so only use this option if your firewall limits access to Tailscale.

**Keep it private:** The app has no sign-in of its own. Do not enable Tailscale Funnel or share the app on the public internet.

## Optional: Docker

If you already use Docker, open a terminal in the app folder and run `docker compose up -d`. The first run may take a few minutes. Open [http://localhost:3000](http://localhost:3000). To stop the app, run `docker compose down`. Your data stays in the `data` folder.

## Using the App

- **Cards:** Click **Add Card** to pick a popular card or enter your own. Use **Edit** to update the rewards and credits to match what your card actually offers. Reward values are estimates.
- **Sync:** Import transactions from a CSV or a text-based PDF bank or card statement. For PDFs, review the parsed rows, choose or create an account, and check the amount signs before importing. No external service is required for statement uploads. Imported or connected accounts hide the sample transactions.
- **Optional bank sync:** You can use Plaid instead of uploading files. It requires your own [Plaid](https://plaid.com) account and approval to connect real banks. For a local setup, the `.env.local` file in the app folder holds those settings. You can leave it alone if you don't want to use Plaid.
- **Back up your data:** Stop the app before copying the `data` folder to a safe, private place. This folder holds your financial records.
