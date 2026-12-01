#!/bin/bash
echo "🛑 Stopping Meteor Wallet Claimer..."
docker stop meteor-wallet-claimer || true
docker rm meteor-wallet-claimer || true
echo "✅ Stopped and removed container."
