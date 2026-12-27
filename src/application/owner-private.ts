export const privateActions = [
  'bot.edit','contact.invite','contact.accept','setup.begin','setup.cancel',
  'bot.delete','route.edit','route.delete','channel.set','channel.clear','telegram.status',
  'login.start',
  'login.cancel',
  'device.logout',
  'contact.remove',
  'contact.send',
  'chat.inspect',
  'chat.seen',
  'card.answer',
  'session.send',
  'privacy.change',
] as const;
export function isPrivate(action: string) {
  return (privateActions as readonly string[]).includes(action);
}
