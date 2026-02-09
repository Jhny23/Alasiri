# Alasiri Motors Platform

A premium online marketplace for used, luxury, and imported vehicles in Kenya, featuring scouting payments, inventory management, and customer dashboards.

## Features
- Dynamic inventory with admin CRUD + multiple photos
- Lead capture for inquiries, scouting, insurance, and sell-your-car forms
- M-Pesa STK Push flow for scouting fee
- User accounts with favorites and comparison lists
- Blog CMS and admin dashboard

## Quick Start
```bash
node server.js
```

Create an admin user by registering normally, then run:
```bash
node scripts/make-admin.js you@example.com
```

## Environment Variables
Create a `.env` file based on `.env.example`.

## M-Pesa
Set your Daraja credentials in `.env`. The scouting fee is processed via STK Push.

## Data
JSON data is stored in `data/store.json`.
