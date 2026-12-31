import type {FastifyInstance,FastifyReply} from 'fastify';
import type {NativeSessionService} from '../application/native-session-service.js';
import {FleetError} from '../application/errors.js';
import type {WebAuth} from './auth.js';

async function supported<T>(reply:FastifyReply,run:()=>T|Promise<T>){
  try{return await run()}
  catch(error){
    if(error instanceof FleetError && error.code==='capability_unavailable')
      return reply.code(422).send({error:error.toJSON()});
    throw error;
  }
}

export function registerNativeSessionRoutes(app:FastifyInstance,auth:WebAuth,service:NativeSessionService){
  app.get('/api/v1/native/adapters', request => {
    auth.authenticate(request);
    return { adapters: service.routes() };
  });
  for(const {key,detail,transcript} of service.routes()){
    const prefix=`/api/v1/native/${key}/sessions`;
    app.get<{Querystring:{view?:string;state?:string;limit?:string;cursor?:string}}>(prefix,(request,reply)=>{
      auth.authenticate(request);
      return supported(reply,()=>service.list(key,request.query));
    });
    if(detail)app.get<{Params:{id:string}}>(`${prefix}/:id`,(request,reply)=>{
      auth.authenticate(request);
      return supported(reply,()=>service.detail(key,request.params.id));
    });
    if(transcript)app.get<{Params:{id:string};Querystring:{limit?:string}}>(`${prefix}/:id/transcript`,(request,reply)=>{
      auth.authenticate(request);
      return supported(reply,()=>service.transcript(key,request.params.id,request.query.limit));
    });
    app.post<{Params:{id:string};Body:{requestId?:unknown;text?:unknown;confirmUnknownOwner?:unknown}}>(`${prefix}/:id/resume`,(request,reply)=>{
      const session=auth.authenticate(request,true);
      return supported(reply,async()=>{
        const result=await service.resume(key,request.params.id,request.body?.requestId,request.body?.text,()=>{
          if(!auth.sessionValid(session))throw new FleetError('unauthorized','Session has expired.');
        },request.body?.confirmUnknownOwner===true);
        reply.code(202);
        return result;
      });
    });
    app.get<{Params:{id:string;requestId:string}}>(`${prefix}/:id/resume/:requestId`,request=>{
      auth.authenticate(request);
      return service.receipt(key,request.params.id,request.params.requestId);
    });
  }
}
