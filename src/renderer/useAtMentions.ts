import { friendName, memberName, type Peer, type SelfInfo } from '@acidify/cecilia-plugin-sdk/model';
import { createSearchIndex, type RendererExtensionContext } from '@acidify/cecilia-plugin-sdk/renderer';
import { useEffect, useMemo, useState } from 'react';

export interface AtTrigger {
  /** Index of the `@` character in the input string. */
  start: number;
  /** Current caret position (exclusive end of the active `@query`). */
  end: number;
  /** Text typed after `@` up to the caret. */
  query: string;
}

export interface AtPersonCandidate {
  id: string;
  kind: 'person';
  name: string;
  secondary?: string;
  uin: number;
  avatarSrc: string;
  searchNames: string[];
  tier: number;
  recentOrder: number;
}

/** Extensible union for `@` mentionable resources (starting with people). */
export type AtCandidate = AtPersonCandidate;

/** An `@` starts a mention wherever it is typed (matching Cecilia's chat composer), running until whitespace. */
const AT_TRIGGER_RE = /@([^\s@]{0,32})$/;
const MAX_VISIBLE_CANDIDATES = 8;

export function findAtTrigger(text: string, caret: number): AtTrigger | null {
  if (caret <= 0 || caret > text.length) return null;
  const before = text.slice(0, caret);
  const match = AT_TRIGGER_RE.exec(before);
  if (!match) return null;
  const query = match[1] ?? '';
  return { start: match.index, end: caret, query };
}

export function formatAtInsertion(candidate: AtCandidate): string {
  switch (candidate.kind) {
    case 'person':
      return `@${candidate.name}(${candidate.uin}) `;
  }
}

export function useAtCandidates(
  ctx: RendererExtensionContext,
  peer: Peer | undefined,
  self: SelfInfo | null,
  active: boolean,
): {
  loading: boolean;
  filter: (query: string) => AtCandidate[];
} {
  const peerScene = peer?.scene;
  const peerUin = peer?.uin;
  const selfUin = self?.uin;
  const selfNickname = self?.nickname;
  const cacheKey = peerScene && peerUin !== undefined ? `${peerScene}:${peerUin}` : 'global';

  const [cache, setCache] = useState<{ key: string; items: AtCandidate[] } | null>(null);
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    if (!active) return;
    if (cache?.key === cacheKey) return;

    let cancelled = false;
    setLoading(true);

    const load = async (): Promise<AtCandidate[]> => {
      if (peerScene === 'group' && peerUin !== undefined) {
        const members = await ctx.contacts.getGroupMembers(peerUin);
        const list: AtPersonCandidate[] = members.map((m) => {
          const display = memberName(m);
          const secondary = m.card && m.nickname && m.card !== m.nickname ? m.nickname : undefined;
          const searchNames = Array.from(new Set([display, m.card, m.nickname, m.title].filter(Boolean)));
          return {
            id: `person:${m.uin}`,
            kind: 'person',
            name: display,
            secondary,
            uin: m.uin,
            avatarSrc: `/avatars/friend/${m.uin}/100`,
            searchNames,
            tier: m.uin === selfUin ? 1 : 0,
            recentOrder: m.lastSpokeAt || 0,
          };
        });
        list.sort((a, b) => b.recentOrder - a.recentOrder || a.tier - b.tier || a.name.localeCompare(b.name));
        return list;
      }

      const friends = await ctx.contacts.listFriends();
      const seen = new Set<number>();
      const list: AtPersonCandidate[] = [];

      const pushFriend = (
        uin: number,
        name: string,
        secondary: string | undefined,
        aliases: string[],
        tier: number,
      ) => {
        if (seen.has(uin)) return;
        seen.add(uin);
        list.push({
          id: `person:${uin}`,
          kind: 'person',
          name,
          secondary,
          uin,
          avatarSrc: `/avatars/friend/${uin}/100`,
          searchNames: Array.from(new Set(aliases.filter(Boolean))),
          tier,
          recentOrder: 0,
        });
      };

      if (peerScene === 'friend' && peerUin !== undefined) {
        const currentFriend = friends.find((f) => f.uin === peerUin);
        if (currentFriend) {
          const display = friendName(currentFriend);
          const secondary =
            currentFriend.remark && currentFriend.nickname && currentFriend.remark !== currentFriend.nickname
              ? currentFriend.nickname
              : undefined;
          pushFriend(
            currentFriend.uin,
            display,
            secondary,
            [display, currentFriend.remark, currentFriend.nickname, currentFriend.qid],
            0,
          );
        }
      }

      if (selfUin) {
        const name = selfNickname?.trim() || String(selfUin);
        pushFriend(selfUin, name, '我', [name, '我'], peerScene === 'friend' ? 1 : 2);
      }

      for (const f of friends) {
        const display = friendName(f);
        const secondary = f.remark && f.nickname && f.remark !== f.nickname ? f.nickname : undefined;
        pushFriend(f.uin, display, secondary, [display, f.remark, f.nickname, f.qid], 2);
      }

      list.sort((a, b) => a.tier - b.tier || a.name.localeCompare(b.name));
      return list;
    };

    void load()
      .then((items) => {
        if (cancelled) return;
        setCache({ key: cacheKey, items });
        setLoading(false);
      })
      .catch(() => {
        if (cancelled) return;
        setCache({ key: cacheKey, items: [] });
        setLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [active, cache?.key, cacheKey, ctx, peerScene, peerUin, selfUin, selfNickname]);

  const items = cache?.key === cacheKey ? cache.items : [];

  const matcher = useMemo(
    () =>
      createSearchIndex(items, (item) => ({
        names: item.searchNames,
        number: item.uin,
        tier: item.tier,
      })),
    [items],
  );

  const filter = useMemo(() => {
    return (query: string): AtCandidate[] => {
      const trimmed = query.trim();
      if (!trimmed) {
        return items.slice(0, MAX_VISIBLE_CANDIDATES);
      }
      return matcher.search(trimmed).slice(0, MAX_VISIBLE_CANDIDATES);
    };
  }, [items, matcher]);

  return { loading: active && cache?.key !== cacheKey && loading, filter };
}
