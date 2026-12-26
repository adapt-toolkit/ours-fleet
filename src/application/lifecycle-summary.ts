import type {CommandReceipt} from './role-command-service.js';

/** Public receipt fields shared by personal settings and Owner tools. */
export function restartSummary(actionId:string|undefined,receipt:CommandReceipt){
  return {
    actionId,state:receipt.state,
    ...(receipt.state==='succeeded' && receipt.conversation==='new'?{conversation:'new'}:{}),
    ...(receipt.recorded===false?{recorded:false}:{}),
    ...(receipt.stoppedWithoutStart===true?{stoppedWithoutStart:true}:{}),
    ...(receipt.state==='succeeded' && receipt.awaitingPermission===true?{awaitingPermission:true}:{}),
    ...(receipt.state==='uncertain' && receipt.supersededBy &&
        ['start','stop','restart_resume','restart_fresh','cancel_fresh'].includes(receipt.supersededBy)
      ? {supersededBy:receipt.supersededBy}:{}),
    ...(receipt.state==='failed' && receipt.startupFailure &&
        ['permissions','adapter','circuit'].includes(receipt.startupFailure)
      ? {startupFailure:receipt.startupFailure}:{}),
    ...(receipt.action==='cancel_fresh'?{action:'cancel_fresh'}:{}),
    ...(receipt.replacementPending===true?{replacementPending:true}:{}),
    ...(receipt.instructionsPending===true ? {instructionsPending:true} : {}),
    ...(receipt.state==='succeeded' && Array.isArray(receipt.applied)
      ? {applied:(['model','effort','permissions'] as const).filter(field=>receipt.applied!.includes(field))} : {}),
  };
}
