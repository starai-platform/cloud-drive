import {defineConfig} from '@playwright/test';
export default defineConfig({
  testDir:'tests/e2e',timeout:60000,workers:1,reporter:'list',
  use:{baseURL:'http://127.0.0.1:6173',viewport:{width:1440,height:960},trace:'retain-on-failure',actionTimeout:15000,channel:process.env.PLAYWRIGHT_CHANNEL??'chrome'},
  webServer:[
    {command:'npx tsx tests/e2e/server.ts',url:'http://127.0.0.1:17310/api/v1/health/live',timeout:30000,reuseExistingServer:false},
    {command:'npm run dev -w @cloud-drive/web -- --host 127.0.0.1 --port 6173',url:'http://127.0.0.1:6173',timeout:30000,reuseExistingServer:false,env:{API_PROXY_TARGET:'http://127.0.0.1:17310'}}
  ]
});
