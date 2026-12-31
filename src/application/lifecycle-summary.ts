import type {CommandReceipt} from './role-command-service.js';

// A request, a process restart and a verified conversation are separate facts.
// Older successful receipts have no conversation evidence.
export function conversationOutcome(receipt: CommandReceipt) {
  if (!['start','restart_resume','restart_fresh'].includes(receipt.action) ||
      receipt.state === 'accepted' || receipt.state === 'running') return;
  if (receipt.alreadyRunning || receipt.stoppedWithoutStart) return 'not_started';
  if (receipt.state === 'succeeded' && !receipt.supersededBy &&
      (receipt.conversation === 'new' || receipt.conversation === 'resumed'))
    return receipt.conversation;
  return 'uncertain';
}

export function conversationNotice(receipt: CommandReceipt) {
  switch (conversationOutcome(receipt)) {
    case 'new': return 'A new conversation started.';
    case 'resumed': return 'Conversation resumed.';
    case 'uncertain': return 'Conversation outcome unconfirmed.';
    case 'not_started': return 'No conversation was started by this request.';
    default: return '';
  }
}

/** Public receipt fields shared by personal settings and Owner tools. */
export function restartSummary(actionId:string|undefined,receipt:CommandReceipt){
  const conversation=conversationOutcome(receipt);
  return {
    actionId,state:receipt.state,
    ...(conversation?{conversation}:{}),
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
