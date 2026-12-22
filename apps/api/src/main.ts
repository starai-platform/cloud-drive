import {createApp} from './app.js';
import {loadConfig} from './config.js';
const config=loadConfig();
const app=await createApp({config});
for(const signal of ['SIGINT','SIGTERM'] as const)process.once(signal,()=>{void app.close().then(()=>{process.exitCode=0;});});
if(process.send){
  process.on('message',message=>{if(message==='shutdown')void app.close().then(()=>{if(process.connected)process.disconnect();process.exitCode=0;});});
  process.once('disconnect',()=>{void app.close().then(()=>{process.exitCode=0;});});
}
try{await app.listen({host:config.host,port:config.port});}catch(error){app.log.error(error);await app.close();process.exitCode=1;}
