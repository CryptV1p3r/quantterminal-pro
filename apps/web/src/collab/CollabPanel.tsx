/**
 * Multiplayer panel (signed in through the top bar's OMS menu): pick or create a chart room, see who is there, manage
 * members and their roles (owner), comment threads anchored to a price and bar time, and the
 * room's voice huddle.
 */

import { RefreshCw } from 'lucide-react';
import { useEffect, useState } from 'react';

import { useOms } from '../oms/session.tsx';
import { ConnectOms } from '../ui/ConnectOms.tsx';
import { button, card, input } from '../ui/panelStyles.ts';
import { formatTime } from '../ui/format.ts';
import type { PaneState } from '../workspace/state.ts';
import { directory, type DirectoryEntry, type Role } from './api.ts';
import type { Collab } from './useCollab.ts';

interface CollabPanelProps {
  collab: Collab;
  /** The pane a joined room binds to. */
  activePane: PaneState | null;
}

const ROLE_LABEL: Record<Role, string> = { view: 'viewer', edit: 'co-editor' };

export function CollabPanel({ collab, activePane }: CollabPanelProps) {
  const oms = useOms().session.connection;
  const [roomName, setRoomName] = useState('');
  const [people, setPeople] = useState<DirectoryEntry[]>([]);
  const [invitee, setInvitee] = useState('');
  const [inviteRole, setInviteRole] = useState<Role>('view');
  const [draft, setDraft] = useState('');
  const [replies, setReplies] = useState<Record<string, string>>({});
  const room = collab.room;
  const owner = room !== null && collab.me !== null && (room.owner_id === collab.me.user_id || collab.me.admin);

  useEffect(() => {
    if (!owner) return;
    directory(oms)
      .then(setPeople)
      .catch(() => setPeople([]));
  }, [owner, oms, room?.room_id]);

  const status = collab.status;
  const huddle = collab.huddle;

  return (
    <div data-testid="collab-panel" className="@container h-full overflow-y-auto text-xs">
      <div className="grid gap-2 p-2 @4xl:h-full @4xl:grid-cols-[minmax(16rem,1fr)_minmax(18rem,1.3fr)_minmax(16rem,1fr)] @4xl:overflow-hidden">
        <div className={`${card} @4xl:overflow-auto`}>
          {collab.me === null ? (
            <ConnectOms panel="collab">Sign in to the OMS to open shared chart rooms.</ConnectOms>
          ) : (
            <div className="flex items-center gap-2">
              <span data-testid="collab-me" className="min-w-0 flex-1 truncate text-ink-muted">
                Signed in as <span className="text-ink">{collab.me.name}</span>
                {collab.me.admin ? ' (administrator)' : ''}
              </span>
              <button
                type="button"
                aria-label="Refresh rooms"
                title="Refresh rooms"
                className={button}
                data-testid="collab-refresh"
                disabled={collab.busy}
                onClick={() => void collab.refresh()}
              >
                <RefreshCw className="size-3.5" />
              </button>
            </div>
          )}
          {collab.error !== null && (
            <span data-testid="collab-error" className="text-down">
              {collab.error}
            </span>
          )}
          {collab.leftOut > 0 && (
            <span data-testid="collab-left-out" className="text-warn">
              This room has too many drawings: {collab.leftOut} are not shown.
            </span>
          )}
          {collab.me !== null && (
            <>
              <span className="font-semibold">Rooms</span>
              <form
                className="flex gap-1"
                onSubmit={(e) => {
                  e.preventDefault();
                  if (roomName.trim() === '') return;
                  void collab.create(roomName.trim()).then(() => setRoomName(''));
                }}
              >
                <input
                  aria-label="New room name"
                  data-testid="collab-room-name"
                  className={`${input} flex-1`}
                  placeholder="Trading desk"
                  value={roomName}
                  onChange={(e) => setRoomName(e.target.value)}
                />
                <button type="submit" className={button} data-testid="collab-create" disabled={collab.busy}>
                  Create
                </button>
              </form>
              <ul className="flex flex-col gap-1" data-testid="collab-rooms">
                {collab.rooms.map((r) => {
                  const joined = collab.session?.room.room_id === r.room_id;
                  return (
                    <li key={r.room_id} data-testid="collab-room" data-room={r.room_id} className="flex items-center gap-1">
                      <span className="flex-1 truncate">
                        {r.name}{' '}
                        <span className="text-ink-muted">
                          · {r.members.length} · you {ROLE_LABEL[r.role]}
                        </span>
                      </span>
                      {joined ? (
                        <button type="button" className={button} data-testid="collab-leave" onClick={collab.leave}>
                          Leave
                        </button>
                      ) : (
                        <button
                          type="button"
                          className={button}
                          data-testid="collab-join"
                          disabled={activePane === null}
                          title={activePane === null ? 'Open a chart first' : `Bind the room to chart ${activePane.id}`}
                          onClick={() => activePane !== null && collab.join(r, activePane.id)}
                        >
                          Join
                        </button>
                      )}
                    </li>
                  );
                })}
                {collab.rooms.length === 0 && <li className="text-ink-muted">No rooms yet: create one and invite people.</li>}
              </ul>
            </>
          )}
        </div>

        <div className={`${card} @4xl:overflow-auto`}>
          {room === null || status === null ? (
            <span className="text-ink-muted">Join a room to share the active chart: cursors, crosshairs, drawings and comments sync live.</span>
          ) : (
            <>
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-semibold">{room.name}</span>
                <span
                  data-testid="collab-status"
                  data-socket={status.socket}
                  data-synced={status.synced}
                  data-direct={status.directPeers}
                  className={status.socket === 'connected' ? 'text-up' : 'text-down'}
                >
                  {status.socket === 'connected' ? (status.synced ? 'live' : 'syncing…') : status.socket}
                </span>
                <span className="text-ink-muted">
                  you are a {ROLE_LABEL[collab.role ?? 'view']} · chart {collab.roomPaneId} · {status.directPeers} direct link{status.directPeers === 1 ? '' : 's'}
                </span>
              </div>
              {status.full && (
                <span role="alert" data-testid="collab-full" className="text-down">
                  This room is full: your changes no longer reach the others. Join again and delete drawings that nobody needs, or open a new room.
                </span>
              )}
              <ul className="flex flex-wrap gap-1" data-testid="collab-presence">
                {collab.presence.map((p) => (
                  <li key={p.clientId} data-testid="collab-person" data-name={p.name} className="flex items-center gap-1 rounded-md bg-panel-raised px-1.5 py-0.5">
                    <span className="inline-block h-2 w-2 rounded-full" style={{ background: p.color }} />
                    {p.name}
                    {p.self ? ' (you)' : ''} <span className="text-ink-muted">{ROLE_LABEL[p.role]}</span>
                  </li>
                ))}
              </ul>
              <span className="font-semibold">Members</span>
              <ul className="flex flex-col gap-0.5" data-testid="collab-members">
                {room.members.map((m) => (
                  <li key={m.user_id} className="flex items-center gap-1" data-testid="collab-member" data-user={m.user_id} data-role={m.role}>
                    <span className="flex-1">
                      {m.name} <span className="text-ink-muted">{ROLE_LABEL[m.role]}</span>
                    </span>
                    {owner && m.user_id !== room.owner_id && (
                      <>
                        <button
                          type="button"
                          className={button}
                          data-testid="collab-toggle-role"
                          onClick={() => void collab.invite(m.user_id, m.role === 'edit' ? 'view' : 'edit')}
                        >
                          Make {m.role === 'edit' ? 'viewer' : 'co-editor'}
                        </button>
                        <button type="button" className={button} onClick={() => void collab.remove(m.user_id)}>
                          Remove
                        </button>
                      </>
                    )}
                  </li>
                ))}
              </ul>
              {owner && (
                <div className="flex flex-wrap items-center gap-1">
                  <select aria-label="Invite" data-testid="collab-invitee" className={input} value={invitee} onChange={(e) => setInvitee(e.target.value)}>
                    <option value="">Invite…</option>
                    {people
                      .filter((p) => !room.members.some((m) => m.user_id === p.user_id))
                      .map((p) => (
                        <option key={p.user_id} value={p.user_id}>
                          {p.name}
                        </option>
                      ))}
                  </select>
                  <select aria-label="Role" data-testid="collab-invite-role" className={input} value={inviteRole} onChange={(e) => setInviteRole(e.target.value as Role)}>
                    <option value="view">viewer</option>
                    <option value="edit">co-editor</option>
                  </select>
                  <button
                    type="button"
                    className={button}
                    data-testid="collab-invite"
                    disabled={invitee === ''}
                    onClick={() => void collab.invite(invitee, inviteRole).then(() => setInvitee(''))}
                  >
                    Invite
                  </button>
                </div>
              )}
              <span className="font-semibold">Voice huddle</span>
              <div className="flex flex-wrap items-center gap-1">
                {huddle === null || huddle.state === 'idle' || huddle.state === 'failed' ? (
                  <button type="button" className={button} data-testid="huddle-join" onClick={collab.startHuddle}>
                    Join huddle
                  </button>
                ) : (
                  <>
                    <button type="button" className={button} data-testid="huddle-mute" aria-pressed={huddle.muted} onClick={() => huddle.setMuted(!huddle.muted)}>
                      {huddle.muted ? 'Unmute' : 'Mute'}
                    </button>
                    <button type="button" className={button} data-testid="huddle-leave" onClick={collab.stopHuddle}>
                      Leave huddle
                    </button>
                  </>
                )}
                <span data-testid="huddle-state" data-state={huddle?.state ?? 'idle'} className="text-ink-muted">
                  {huddle?.state === 'joined' ? 'in the huddle' : huddle?.state === 'joining' ? 'joining…' : ''}
                </span>
                {huddle?.error != null && <span className="text-down">{huddle.error}</span>}
              </div>
              <ul className="flex flex-col gap-0.5" data-testid="huddle-peers">
                {huddle?.peers().map((p) => (
                  <li key={`${p.userId} ${p.peerId}`} data-testid="huddle-peer" data-connection={p.connection} data-bytes={p.bytesReceived} className="flex items-center gap-1">
                    <span className="w-24 truncate">{p.name}</span>
                    <span className="text-ink-muted">{p.connection}</span>
                    <span className="h-1.5 w-16 overflow-hidden rounded bg-panel-edge">
                      <span className="block h-full bg-up" style={{ width: `${Math.min(100, Math.round(p.level * 300))}%` }} />
                    </span>
                    <span className="text-ink-muted tabular-nums">{(p.bytesReceived / 1024).toFixed(1)} KiB</span>
                  </li>
                ))}
              </ul>
            </>
          )}
        </div>

        <div className={`${card} @4xl:overflow-auto`}>
          <div className="flex items-center gap-1">
            <span className="flex-1 font-semibold">Comments</span>
            {room !== null && collab.role === 'edit' && (
              <button type="button" className={button} data-testid="comment-pick" aria-pressed={collab.pickMode} onClick={() => collab.setPickMode(!collab.pickMode)}>
                {collab.pickMode ? 'Click the chart…' : 'Comment on chart'}
              </button>
            )}
          </div>
          {collab.pendingPin !== null && (
            <form
              className="flex flex-col gap-1"
              onSubmit={(e) => {
                e.preventDefault();
                if (draft.trim() === '') return;
                void collab.comment(draft.trim()).then(() => setDraft(''));
              }}
            >
              <span className="text-ink-muted" data-testid="comment-anchor" data-price={collab.pendingPin.price} data-time={collab.pendingPin.time}>
                at {collab.pendingPin.price.toFixed(4)} · {formatTime(collab.pendingPin.time)}
              </span>
              <textarea aria-label="Comment" data-testid="comment-text" className={`${input} h-14`} value={draft} onChange={(e) => setDraft(e.target.value)} />
              <span className="flex gap-1">
                <button type="submit" className={button} data-testid="comment-post">
                  Post
                </button>
                <button type="button" className={button} onClick={collab.cancelPin}>
                  Cancel
                </button>
              </span>
            </form>
          )}
          <ol className="flex flex-col gap-1.5" data-testid="comment-threads">
            {collab.threads.map((t, i) => (
              <li
                key={t.id}
                data-testid="comment-thread"
                data-thread={t.id}
                data-price={t.price}
                data-time={t.ts}
                data-resolved={t.resolved}
                className={`rounded-md p-2 ${t.id === collab.selectedThread ? 'bg-panel-hover ring-1 ring-edge-strong' : 'bg-panel-raised'} ${t.resolved ? 'opacity-60' : ''}`}
                onClick={() => collab.selectThread(t.id)}
              >
                <div className="flex items-center gap-1 text-ink-muted">
                  <span className="rounded-full bg-edge-strong px-1.5 text-ink">{i + 1}</span>
                  <span className="flex-1">
                    {t.price.toFixed(4)} · {formatTime(t.ts)}
                  </span>
                  {collab.role === 'edit' && (
                    <button
                      type="button"
                      className={button}
                      data-testid="comment-resolve"
                      onClick={(e) => {
                        e.stopPropagation();
                        void collab.resolve(t.id, !t.resolved);
                      }}
                    >
                      {t.resolved ? 'Reopen' : 'Resolve'}
                    </button>
                  )}
                </div>
                {t.messages.map((m) => (
                  <p key={m.id} data-testid="comment-message" className="mt-0.5">
                    <span className="text-ink-muted">{m.author_name}:</span> {m.text}
                  </p>
                ))}
                {collab.role === 'edit' && (
                  <form
                    className="mt-1 flex gap-1"
                    onSubmit={(e) => {
                      e.preventDefault();
                      const text = (replies[t.id] ?? '').trim();
                      if (text === '') return;
                      void collab.reply(t.id, text).then(() => setReplies((r) => ({ ...r, [t.id]: '' })));
                    }}
                  >
                    <input
                      aria-label="Reply"
                      data-testid="comment-reply"
                      className={`${input} flex-1`}
                      value={replies[t.id] ?? ''}
                      onChange={(e) => setReplies((r) => ({ ...r, [t.id]: e.target.value }))}
                    />
                    <button type="submit" className={button} data-testid="comment-reply-send">
                      Reply
                    </button>
                  </form>
                )}
              </li>
            ))}
            {room !== null && collab.threads.length === 0 && <li className="text-ink-muted">No comments in this room.</li>}
          </ol>
        </div>
      </div>
    </div>
  );
}
