import {
  friendName,
  groupName,
  memberName,
  type Peer,
  peerKey,
  type SelfInfo,
} from '@acidify/cecilia-plugin-sdk/model';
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

export interface AtGroupCandidate {
  id: string;
  kind: 'group';
  name: string;
  secondary?: string;
  uin: number;
  avatarSrc: string;
  searchNames: string[];
  tier: number;
  recentOrder: number;
}

/** Extensible union for `@` mentionable resources (people and group chats). */
export type AtCandidate = AtPersonCandidate | AtGroupCandidate;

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
    case 'group':
      return `@${candidate.name}(group/${candidate.uin}) `;
  }
}

function compareCandidates(a: AtCandidate, b: AtCandidate): number {
  return a.tier - b.tier || b.recentOrder - a.recentOrder || a.name.localeCompare(b.name);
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
      const conversations = await ctx.chat.listConversations().catch(() => []);
      const recentByPeer = new Map<string, number>();
      for (const conv of conversations) {
        recentByPeer.set(peerKey(conv.peer), conv.time || 0);
      }

      if (peerScene === 'group' && peerUin !== undefined) {
        const [members, groups] = await Promise.all([
          ctx.contacts.getGroupMembers(peerUin).catch(() => []),
          ctx.contacts.listGroups().catch(() => []),
        ]);

        const list: AtCandidate[] = members.map((m) => {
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

        for (const g of groups) {
          if (g.uin === peerUin) continue;
          const display = groupName(g);
          const secondary = g.remark && g.name && g.remark !== g.name ? g.name : undefined;
          list.push({
            id: `group:${g.uin}`,
            kind: 'group',
            name: display,
            secondary,
            uin: g.uin,
            avatarSrc: `/avatars/group/${g.uin}/100`,
            searchNames: Array.from(new Set([display, g.remark, g.name].filter(Boolean))),
            tier: 2,
            recentOrder: recentByPeer.get(peerKey({ scene: 'group', uin: g.uin })) ?? 0,
          });
        }

        list.sort(compareCandidates);
        return list;
      }

      const [friends, groups] = await Promise.all([
        ctx.contacts.listFriends().catch(() => []),
        ctx.contacts.listGroups().catch(() => []),
      ]);

      const seenPersons = new Set<number>();
      const list: AtCandidate[] = [];

      const pushPerson = (
        uin: number,
        name: string,
        secondary: string | undefined,
        aliases: string[],
        tier: number,
        recentOrder: number,
      ) => {
        if (seenPersons.has(uin)) return;
        seenPersons.add(uin);
        list.push({
          id: `person:${uin}`,
          kind: 'person',
          name,
          secondary,
          uin,
          avatarSrc: `/avatars/friend/${uin}/100`,
          searchNames: Array.from(new Set(aliases.filter(Boolean))),
          tier,
          recentOrder,
        });
      };

      const isFriendChat = peerScene === 'friend' && peerUin !== undefined;
      if (isFriendChat) {
        const currentFriend = friends.find((f) => f.uin === peerUin);
        if (currentFriend) {
          const display = friendName(currentFriend);
          const secondary =
            currentFriend.remark && currentFriend.nickname && currentFriend.remark !== currentFriend.nickname
              ? currentFriend.nickname
              : undefined;
          pushPerson(
            currentFriend.uin,
            display,
            secondary,
            [display, currentFriend.remark, currentFriend.nickname, currentFriend.qid],
            0,
            recentByPeer.get(peerKey({ scene: 'friend', uin: currentFriend.uin })) ?? 0,
          );
        }
      }

      if (selfUin) {
        const name = selfNickname?.trim() || String(selfUin);
        pushPerson(selfUin, name, '我', [name, '我'], isFriendChat ? 1 : 2, 0);
      }

      const recentTier = isFriendChat ? 2 : 0;
      const otherTier = isFriendChat ? 3 : 1;

      for (const g of groups) {
        const display = groupName(g);
        const secondary = g.remark && g.name && g.remark !== g.name ? g.name : undefined;
        const recentOrder = recentByPeer.get(peerKey({ scene: 'group', uin: g.uin })) ?? 0;
        list.push({
          id: `group:${g.uin}`,
          kind: 'group',
          name: display,
          secondary,
          uin: g.uin,
          avatarSrc: `/avatars/group/${g.uin}/100`,
          searchNames: Array.from(new Set([display, g.remark, g.name].filter(Boolean))),
          tier: recentOrder > 0 ? recentTier : otherTier,
          recentOrder,
        });
      }

      for (const f of friends) {
        const display = friendName(f);
        const secondary = f.remark && f.nickname && f.remark !== f.nickname ? f.nickname : undefined;
        const recentOrder = recentByPeer.get(peerKey({ scene: 'friend', uin: f.uin })) ?? 0;
        pushPerson(
          f.uin,
          display,
          secondary,
          [display, f.remark, f.nickname, f.qid],
          recentOrder > 0 ? recentTier : otherTier,
          recentOrder,
        );
      }

      list.sort(compareCandidates);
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
