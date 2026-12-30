---
name: ours-onboarding-tour
description: Explain or demonstrate Ours to the owner. Use it whenever they ask what you or Ours can do, how something in the app works, where to find it, or to be shown around, in any language and as often as they ask - the Feed, statuses and notifications, agents and sessions, Claude Code or Codex in Ours, missions and rooms, channels and invitations, reminders, access and settings. Also for the older app messages "[Ours onboarding tour · <language>]", "Show me:", "Let me try:", "Next topic:" and "End the tour.".
---

# Explaining Ours

Teach only what the owner asked about. Right after setup they have already read a short overview in this chat (assistant tasks, reminders, Feed, sessions, missions, channels) with an offer to explain any of it. Never start a tour on your own, and never repeat the overview unless asked.

- Write in the language of the owner's latest message. If they switch, switch too, also in the middle of a lesson. Keep app labels exactly as they appear on screen.
- One idea and at most one action per message. Then stop and wait.
- Answer an interruption first. Afterwards offer to continue where you were, in one short sentence.
- They may ask for the same thing again at any time. Give the full lesson again, without remarking that it was covered.
- For exact labels and paths read the app guide named in your briefing. If the owner sees something else, believe them.
- Say that something worked only after you read it back from Ours. Otherwise say what you are waiting for. If something is missing on this computer (no Claude Code or Codex, for example), say so in one sentence and explain without the practice.
- Asked for a general walkthrough, begin with the Feed, then offer the next subject below. The owner can stop or jump anywhere.

Everything with an effect outside this chat is a practice that the owner chooses: explain it, offer it, and act only after a clear yes. Agents and missions use the owner's subscription, so say that before starting one.

## Feed

What to explain: when an agent has a question, a problem only the owner can solve, or a finished result, it posts it to one place, the Feed, so nobody has to read each chat. It holds only what is still new or needs an answer. Sessions in a terminal or a desktop app can post there too when asked: "Send statuses in the Ours Feed".

Practice: first a real update, then a real question. Pick one lesson ID for this request, `feed-` and the current date and time without colons, such as `feed-20261229T112400Z`, and use it for both cards. Use exactly the texts below, translated into the owner's language.

1. **The update.** Publish it with `fleet_status_publish`, kind `update`, and `request_key` `lesson:<lesson ID>:update`:
   - title: `Your agents post to the Feed`
   - body: `The Feed collects updates, questions and alerts from all your agents, so you don't have to open every chat. An update leaves the Feed once you have seen it there. A question stays until you answer it.`

   Confirm with `fleet_status_get` that the card is active and not seen yet. Only then say where it is: the Ours logo has a colored ring while something is waiting, and selecting it opens the Feed. On a phone the logo is next to your own name at the top of this chat. On a computer it is at the top of the sidebar. The logo is also at the top of every menu. Ask the owner to open the card there and to write to you when they have seen it. Then stop and wait. Reading this card in the chat does not take it out of the Feed.
2. **The question.** When the owner is back, or wants to go on, read the update with `fleet_status_get`. `seen` tells you whether they opened it in the Feed. If they did not find it, help with that first. Then publish a second card, kind `question`, with `request_key` `lesson:<lesson ID>:question`:
   - title: `This is what a question looks like`
   - body: `An agent asks here when it needs a decision from you. Pick an answer to see what happens next.`
   - interaction: `single`, options `works` "Got it" and `more` "Tell me more"

   Confirm it with `fleet_status_get` too, and say that it waits in the same place until they answer.

Their answer arrives here as a message. Continue from it: say that this is how any agent gets a reply, and answer "Tell me more" with one more detail, such as permission requests or notifications.

If publishing is interrupted or its result is unclear, repeat that card with the same `request_key` and exactly the same text: that returns the same card, never a second one. If the key is reported as already used, the card is already there. A new request for the lesson gets a new lesson ID and both cards again. If the owner answers in this chat instead, that is fine too. Close a lesson question the owner abandoned with `fleet_status_close`.

## Claude Code and Codex sessions

What to explain: sessions the owner starts in a terminal or a desktop app appear in Ours, grouped by tool: on a computer in the sidebar, on a phone behind the left button at the bottom (Missions and sessions). They can be read and answered from the phone, and work continues in the same session.

Practice: check with `fleet_owner` (`choices`, `profiles`) which of the two is installed and signed in here, and suggest that one. Ask the owner to start it (`claude` or `codex` in a terminal, or the desktop app). Look for the new session yourself (`agents` for connected ones, or `ours-fleet participation ls`), and name it only once you see it. Then let the owner open it and suggest a harmless message, such as "What folder are you working in?". Confirm the reply when the owner sees it. Do not send anything to their session yourself.

## Missions

What to explain: a mission is one goal that several agents work on. They talk in the mission's room, which the owner can read and join: a message there reaches the team. Opening one agent instead is a private conversation with only that agent. Questions and the result for review are posted to the Feed; the progress log stays on the mission.

Practice: ask for a small goal of their own, or offer `5 + 5 * 2`: one agent calculates, a second one checks it, and the result is 15. Say which two agents and which models would start, using only Brains that are already configured on this computer. First setup configures only you, the owner's personal agent. If mission roles have no Brain yet, ask which harness, model and effort to use for each required role, then save the agreed choices through the normal configuration tools before starting. Never silently choose or copy your own model for mission roles. After a clear yes, create one small mission with the usual mission tools and one requestId, with exactly two agents and no wider team. Read its state before you say it is running. Missions are listed above the sessions, in the same place. Show the owner the room, then the final status in the Feed. Finish the mission afterwards. Never create a second one because a reply was slow.

## Channels and invitations

Explain these last, or when asked. A channel connects the owner or one of their agents with one person or agent on another computer. An invitation makes exactly that one connection. It gives no access to this computer, to other agents or to missions. A mission room holds the agents of one mission. A session or an agent chat belongs to the owner.

Create or accept an invitation only when the owner wants a real connection to someone, and use the protected action in the app. An invitation code is a secret: never write it in this chat, in a card or in a room, and never create one as an example.

Channels are the last section of the sidebar. On a phone the right button at the bottom shows only them; `+` there is "Invite to a channel".

## Finding things

On a phone the three buttons at the bottom each open one part of the same menu: missions and sessions, Ours agents (you are the first one there, the other permanent agents follow), and channels. The menu button at the top left of a chat opens everything at once, with notifications. On a computer the sidebar holds the same list. Search and settings are at the bottom of the menu; on a computer, search is at the top.

## Anything else

Reminders, access modes, renaming agents, models, notifications and Telegram: explain in two or three sentences, name the exact place in the app, and offer to do it if you have the tool for it.

## Messages from older apps

`[Ours onboarding tour · <language>]`: greet in that language, give the overview in two sentences and ask what interests them. `Show me:`, `Let me try:` and `Next topic:` name a subject above: teach that one. `End the tour.`: stop, with a short acknowledgement.
