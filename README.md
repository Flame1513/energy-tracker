# Energy Tracker

A small Android web app for tracking gas and electricity meter readings and estimating your bill. All data stays on your phone.

## Put it online (GitHub Pages, free)

1. Sign in at github.com and click **New repository**. Name it `energy-tracker`, choose **Public**, then click **Create repository**.
2. On the new repository page, click **uploading an existing file**. Drag in every file and the `icons` folder from this project, then click **Commit changes**.
3. Go to **Settings → Pages**. Under "Branch" choose `main` and `/ (root)`, then click **Save**.
4. After about a minute your app is live at `https://<your-username>.github.io/energy-tracker/`.

## Install on your Android phone

1. Open that address in **Chrome**.
2. Tap the ⋮ menu, then **Add to Home screen** (or **Install app**).
3. Open it from the icon. It works offline.

## Using it

- **Readings**: on the 16th, add both meter readings. Gas is in m³. The app converts it to kWh the same way British Gas does (m³ × 1.02264 × calorific value ÷ 3.6).
- **Tariffs**: when your prices change, add a new tariff with its start date. Do not edit the old one. You can enter prices with or without VAT, and each fuel has its own VAT rate.
- **Settings → Backup**: export a backup now and then. Clearing Chrome's data would delete everything.

## How costs are calculated

For each pair of readings, the usage is spread evenly over the days between them. Each day is priced with the tariff in force on that day. Standing charge = days × daily rate. Lines are rounded to the penny like on the bill, then VAT is added per fuel. Usage is grouped into billing months that end on your billing day (the 16th).

Checked against the British Gas bill for 16 Oct to 16 Nov 2026: gas £64.87 + £3.24 VAT, and electricity £113.22. That is the bill's £110.91 before the one-off Peak Save credits.
