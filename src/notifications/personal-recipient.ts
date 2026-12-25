import { createHash } from 'node:crypto';
import { producerConfig, type ProducerConfig } from './outbox.js';

export const recipient=(c:ProducerConfig)=>createHash('sha256').update(JSON.stringify([c.origin,c.token])).digest('hex');
export function currentRecipient(){
 try{const c=producerConfig();return c?recipient(c):null}catch{return null}
}
