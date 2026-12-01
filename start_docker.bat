@echo off
echo Building Docker image...
docker build -t meteor-wallet-claimer .

echo Starting Docker container...
docker rm -f meteor-wallet-claimer 2>nul

docker run -d ^
  --name meteor-wallet-claimer ^
  --restart unless-stopped ^
  --env-file .env ^
  -v "%cd%:/app" ^
  meteor-wallet-claimer

echo Container started! Use 'docker logs -f meteor-wallet-claimer' to see output.
pause
