import type { MainExtensionContext } from '@acidify/cecilia-plugin-sdk/main';
import {
  friendCategoryLabel,
  friendName,
  type GroupCategoriesState,
  groupName,
  isRobotUin,
  maxFriendCategoryNameLength,
  maxGroupCategories,
  maxGroupCategoryNameLength,
} from '@acidify/cecilia-plugin-sdk/model';
import { tool } from 'ai';
import { z } from 'zod';

import type { AgentBatchApprovalItem, AgentBatchApprovalSpec } from '../types.ts';

export interface BatchApprovalRequestInput {
  toolCallId?: string;
  title: string;
  batch: AgentBatchApprovalSpec;
  signal?: AbortSignal;
}

export interface BatchApprovalDecision {
  approved: boolean;
  approvedItemIds: string[];
}

export type BatchApprovalRequester = (input: BatchApprovalRequestInput) => Promise<BatchApprovalDecision>;

export const CONTACT_WRITE_TOOL_NAME = 'apply_contact_changes' as const;

const applyContactChangesInputSchema = z.object({
  summary: z
    .string()
    .trim()
    .max(120)
    .optional()
    .describe('本次整理方案的一句话说明（展示在确认卡片顶部），如“按近期聊天主题整理好友与群聊分组”'),
  friendCategories: z
    .object({
      create: z
        .array(z.string().trim().min(1).max(maxFriendCategoryNameLength))
        .max(20)
        .optional()
        .describe('要新建的服务端好友分组名称列表'),
      rename: z
        .array(
          z.object({
            categoryId: z.number().int().min(0),
            name: z.string().trim().min(1).max(maxFriendCategoryNameLength),
          }),
        )
        .max(20)
        .optional()
        .describe('要重命名的服务端好友分组'),
      delete: z
        .array(z.number().int().positive())
        .max(20)
        .optional()
        .describe('要删除的非默认服务端好友分组 ID（id=0 不可删除；原成员自动回到默认分组）'),
      reorder: z
        .array(z.number().int().min(0))
        .min(1)
        .max(100)
        .optional()
        .describe('新的服务端好友分组完整显示顺序（categoryId 数组）'),
    })
    .optional()
    .describe('服务端好友分组结构变更（新建/重命名/删除/排序）'),
  friendMoves: z
    .array(
      z.object({
        uin: z.number().int().positive().describe('好友 QQ 号（非机器人）'),
        categoryId: z.number().int().min(0).optional().describe('目标已有分组 ID（与 categoryName 二选一）'),
        categoryName: z
          .string()
          .trim()
          .min(1)
          .max(maxFriendCategoryNameLength)
          .optional()
          .describe('目标分组名称（可直接填写已有分组名或本次 create 中新建的分组名）'),
      }),
    )
    .max(200)
    .optional()
    .describe('批量将指定好友增量移动到目标好友分组（不影响未提及的其他好友）'),
  friendRemarks: z
    .array(
      z.object({
        uin: z.number().int().positive().describe('好友 QQ 号'),
        remark: z.string().trim().max(64).describe('新备注名称；传空字符串 "" 表示清空备注'),
      }),
    )
    .max(200)
    .optional()
    .describe('批量修改或清空好友备注'),
  groupCategories: z
    .object({
      create: z
        .array(z.string().trim().min(1).max(maxGroupCategoryNameLength))
        .max(30)
        .optional()
        .describe('要新建的本地群聊分组名称列表'),
      rename: z
        .array(
          z.object({
            categoryId: z.string().trim().min(1).max(64),
            name: z.string().trim().min(1).max(maxGroupCategoryNameLength),
          }),
        )
        .max(30)
        .optional()
        .describe('要重命名的本地群聊分组'),
      delete: z
        .array(z.string().trim().min(1).max(64))
        .max(30)
        .optional()
        .describe('要删除的本地群聊分组 ID（其下群聊会回到未分组）'),
      reorder: z
        .array(z.string().trim().min(1).max(64))
        .min(1)
        .max(maxGroupCategories)
        .optional()
        .describe('新的本地群聊分组显示顺序（categoryId 数组）'),
    })
    .optional()
    .describe('Cecilia 本地群聊分组结构变更（新建/重命名/删除/排序）'),
  groupMoves: z
    .array(
      z.object({
        groupUin: z.number().int().positive().describe('群号'),
        categoryId: z
          .string()
          .trim()
          .min(1)
          .max(64)
          .nullable()
          .optional()
          .describe('目标本地群聊分组 ID；传 null 表示移出分组（设为未分组）'),
        categoryName: z
          .string()
          .trim()
          .min(1)
          .max(maxGroupCategoryNameLength)
          .optional()
          .describe('目标本地群聊分组名称（可直接填写已有分组名或本次 create 中新建的分组名）'),
      }),
    )
    .max(200)
    .optional()
    .describe('批量将指定群聊增量分配到本地群聊分组（不影响未提及的其他群聊）'),
});

type ApplyContactChangesInput = z.infer<typeof applyContactChangesInputSchema>;

type PlannedAction =
  | { id: string; kind: 'friend-cat-create'; name: string }
  | { id: string; kind: 'friend-cat-rename'; categoryId: number; oldName: string; name: string }
  | { id: string; kind: 'friend-cat-delete'; categoryId: number; oldName: string }
  | { id: string; kind: 'friend-cat-reorder'; categoryIds: number[] }
  | {
      id: string;
      kind: 'friend-move';
      uin: number;
      displayName: string;
      fromLabel: string;
      targetCategoryId?: number;
      targetCategoryName: string;
      dependsOnId?: string;
    }
  | {
      id: string;
      kind: 'friend-remark';
      uin: number;
      displayName: string;
      oldRemark: string;
      remark: string;
    }
  | { id: string; kind: 'group-cat-create'; name: string }
  | { id: string; kind: 'group-cat-rename'; categoryId: string; oldName: string; name: string }
  | { id: string; kind: 'group-cat-delete'; categoryId: string; oldName: string }
  | { id: string; kind: 'group-cat-reorder'; categoryIds: string[] }
  | {
      id: string;
      kind: 'group-move';
      groupUin: number;
      displayName: string;
      fromLabel: string;
      targetCategoryId?: string | null;
      targetCategoryName: string;
      dependsOnId?: string;
    };

function sanitizeLabel(value: string | undefined, fallback: string): string {
  const cleaned = value?.replace(/[\r\n\t]+/g, ' ').trim();
  return cleaned && cleaned.length > 0 ? cleaned : fallback;
}

function formatErr(error: unknown): string {
  if (error instanceof Error && error.message.trim()) return error.message.trim();
  return String(error || '操作失败');
}

async function runWithConcurrency<T>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T) => Promise<void>,
): Promise<void> {
  if (items.length === 0) return;
  let cursor = 0;
  const count = Math.min(concurrency, items.length);
  await Promise.all(
    Array.from({ length: count }, async () => {
      while (cursor < items.length) {
        const current = items[cursor++];
        if (current === undefined) break;
        await worker(current);
      }
    }),
  );
}

export function createContactWriteTools(
  ctx: MainExtensionContext,
  options: {
    requestBatchApproval?: BatchApprovalRequester;
  },
) {
  return {
    [CONTACT_WRITE_TOOL_NAME]: tool({
      description:
        '批量提交好友分组调整（QQ 服务端）、好友备注修改（QQ 服务端）以及群聊分组调整（Cecilia 本地）。会弹出单张交互式确认卡片，支持用户逐项勾选或取消勾选后再执行；支持在同一批次中新建分组并直接按 categoryName 将好友/群聊归入该新分组。请尽量把同一轮整理的所有变更合并到一次调用中，减少用户确认次数。',
      inputSchema: applyContactChangesInputSchema,
      execute: async (input: ApplyContactChangesInput, { toolCallId, abortSignal }) => {
        if (!options.requestBatchApproval) {
          throw new Error('当前会话不支持交互式写入确认，已中止联系人修改操作。');
        }

        const needFriends = Boolean(
          input.friendCategories ||
            (input.friendMoves && input.friendMoves.length > 0) ||
            (input.friendRemarks && input.friendRemarks.length > 0),
        );
        const needGroups = Boolean(input.groupCategories || (input.groupMoves && input.groupMoves.length > 0));

        if (!needFriends && !needGroups) {
          return {
            executed: 0,
            skipped: 0,
            failed: 0,
            formatted: '未提供任何待执行的联系人或分组变更。',
          };
        }

        const [friends, friendCategories, groups, groupCatState] = await Promise.all([
          needFriends ? ctx.contacts.listFriends(abortSignal) : Promise.resolve([]),
          needFriends ? ctx.contacts.listFriendCategories(abortSignal) : Promise.resolve([]),
          needGroups ? ctx.contacts.listGroups(abortSignal) : Promise.resolve([]),
          needGroups
            ? ctx.contacts
                .getGroupCategories(abortSignal)
                .catch((): GroupCategoriesState => ({ categories: [], assignments: {} }))
            : Promise.resolve<GroupCategoriesState>({ categories: [], assignments: {} }),
        ]);

        const friendByUin = new Map(friends.map((f) => [f.uin, f]));
        const friendCatById = new Map(friendCategories.map((c) => [c.id, c]));
        const friendCatByName = new Map(friendCategories.map((c) => [c.name, c]));
        const groupByUin = new Map(groups.map((g) => [g.uin, g]));
        const groupCatById = new Map(groupCatState.categories.map((c) => [c.id, c]));
        const groupCatByName = new Map(groupCatState.categories.map((c) => [c.name, c]));

        const actions: PlannedAction[] = [];
        const uiItems: AgentBatchApprovalItem[] = [];
        const notes: string[] = [];

        // 1. Server friend category structure changes
        const pendingFriendCreateIdByName = new Map<string, string>();
        const renamedFriendCatNames = new Map<number, string>();
        const deletedFriendCatIds = new Set<number>();

        if (input.friendCategories?.create) {
          const seenNames = new Set<string>();
          for (const rawName of input.friendCategories.create) {
            const name = rawName.trim();
            if (!name || seenNames.has(name)) continue;
            seenNames.add(name);
            if (friendCatByName.has(name)) {
              notes.push(`好友分组「${name}」已存在，将直接复用`);
              continue;
            }
            const id = `fc-create-${actions.length}`;
            pendingFriendCreateIdByName.set(name, id);
            actions.push({ id, kind: 'friend-cat-create', name });
            uiItems.push({
              id,
              section: 'friend-categories',
              sectionTitle: '好友分组（QQ 服务端）',
              label: `新建分组「${name}」`,
              scope: 'server',
              defaultSelected: true,
            });
          }
        }

        if (input.friendCategories?.rename) {
          for (const item of input.friendCategories.rename) {
            const existing = friendCatById.get(item.categoryId);
            if (!existing) {
              notes.push(`未找到好友分组 #${item.categoryId}，已跳过重命名`);
              continue;
            }
            const oldName = friendCategoryLabel(existing.id, existing.name);
            const nextName = item.name.trim();
            if (!nextName || nextName === existing.name) continue;
            const id = `fc-rename-${item.categoryId}`;
            renamedFriendCatNames.set(item.categoryId, nextName);
            actions.push({ id, kind: 'friend-cat-rename', categoryId: item.categoryId, oldName, name: nextName });
            uiItems.push({
              id,
              section: 'friend-categories',
              sectionTitle: '好友分组（QQ 服务端）',
              label: `重命名分组 #${item.categoryId}`,
              detail: `${oldName} → ${nextName}`,
              scope: 'server',
              defaultSelected: true,
            });
          }
        }

        if (input.friendCategories?.delete) {
          const seenDel = new Set<number>();
          for (const catId of input.friendCategories.delete) {
            if (seenDel.has(catId)) continue;
            seenDel.add(catId);
            if (catId === 0) {
              notes.push('默认好友分组（#0）不能删除，已跳过');
              continue;
            }
            const existing = friendCatById.get(catId);
            if (!existing) {
              notes.push(`未找到好友分组 #${catId}，已跳过删除`);
              continue;
            }
            const oldName = friendCategoryLabel(existing.id, existing.name);
            const id = `fc-delete-${catId}`;
            deletedFriendCatIds.add(catId);
            actions.push({ id, kind: 'friend-cat-delete', categoryId: catId, oldName });
            uiItems.push({
              id,
              section: 'friend-categories',
              sectionTitle: '好友分组（QQ 服务端）',
              label: `删除分组「${oldName}」`,
              detail: '原成员将移回默认分组',
              scope: 'server',
              destructive: true,
              defaultSelected: true,
            });
          }
        }

        if (input.friendCategories?.reorder && input.friendCategories.reorder.length > 0) {
          const uniqueOrder = Array.from(new Set(input.friendCategories.reorder));
          const namesPreview = uniqueOrder
            .map((cid) => {
              const renamed = renamedFriendCatNames.get(cid);
              if (renamed) return renamed;
              const existing = friendCatById.get(cid);
              return existing ? friendCategoryLabel(existing.id, existing.name) : `#${cid}`;
            })
            .join(' → ');
          const id = 'fc-reorder';
          actions.push({ id, kind: 'friend-cat-reorder', categoryIds: uniqueOrder });
          uiItems.push({
            id,
            section: 'friend-categories',
            sectionTitle: '好友分组（QQ 服务端）',
            label: '调整好友分组顺序',
            detail: namesPreview,
            scope: 'server',
            defaultSelected: true,
          });
        }

        // 2. Incremental friend category assignments
        if (input.friendMoves && input.friendMoves.length > 0) {
          // Last entry wins if the model duplicated a friend UIN.
          const dedupedMoves = new Map<number, (typeof input.friendMoves)[number]>();
          for (const m of input.friendMoves) dedupedMoves.set(m.uin, m);

          for (const move of dedupedMoves.values()) {
            const friend = friendByUin.get(move.uin);
            if (!friend) {
              notes.push(`QQ ${move.uin} 不在当前好友列表中，已跳过移动`);
              continue;
            }
            if (isRobotUin(move.uin)) {
              notes.push(`跳过机器人「${sanitizeLabel(friendName(friend), String(move.uin))}」（不支持修改分组）`);
              continue;
            }

            let targetCategoryId: number | undefined;
            let targetCategoryName: string | undefined;
            let dependsOnId: string | undefined;

            if (move.categoryId !== undefined) {
              if (deletedFriendCatIds.has(move.categoryId)) {
                notes.push(
                  `跳过将 ${sanitizeLabel(friendName(friend), String(move.uin))} 移入待删除分组 #${move.categoryId}`,
                );
                continue;
              }
              const existing = friendCatById.get(move.categoryId);
              if (!existing) {
                notes.push(
                  `未找到好友分组 #${move.categoryId}，已跳过移动 ${sanitizeLabel(friendName(friend), String(move.uin))}`,
                );
                continue;
              }
              targetCategoryId = existing.id;
              targetCategoryName =
                renamedFriendCatNames.get(existing.id) ?? friendCategoryLabel(existing.id, existing.name);
            } else if (move.categoryName) {
              const wantedName = move.categoryName.trim();
              const existing = friendCatByName.get(wantedName);
              if (existing && !deletedFriendCatIds.has(existing.id)) {
                targetCategoryId = existing.id;
                targetCategoryName =
                  renamedFriendCatNames.get(existing.id) ?? friendCategoryLabel(existing.id, existing.name);
              } else {
                const createItemId = pendingFriendCreateIdByName.get(wantedName);
                if (!createItemId) {
                  notes.push(
                    `目标好友分组「${wantedName}」不存在且未在本批新建，已跳过 ${sanitizeLabel(friendName(friend), String(move.uin))}`,
                  );
                  continue;
                }
                targetCategoryName = wantedName;
                dependsOnId = createItemId;
              }
            } else {
              notes.push(`移动好友 ${move.uin} 缺少目标分组 categoryId/categoryName，已跳过`);
              continue;
            }

            if (targetCategoryId !== undefined && friend.categoryId === targetCategoryId) {
              continue;
            }

            const displayName = sanitizeLabel(friendName(friend), String(move.uin));
            const fromLabel = friendCategoryLabel(friend.categoryId, friend.category);
            const id = `f-move-${move.uin}`;
            actions.push({
              id,
              kind: 'friend-move',
              uin: move.uin,
              displayName,
              fromLabel,
              targetCategoryId,
              targetCategoryName,
              dependsOnId,
            });
            uiItems.push({
              id,
              section: 'friend-moves',
              sectionTitle: '好友分组归类（QQ 服务端）',
              label: displayName,
              detail: `${fromLabel} → ${targetCategoryName}`,
              meta: String(move.uin),
              peer: { scene: 'friend', uin: move.uin },
              dependsOnId,
              scope: 'server',
              defaultSelected: true,
            });
          }
        }

        // 3. Batch friend remark updates
        if (input.friendRemarks && input.friendRemarks.length > 0) {
          const dedupedRemarks = new Map<number, string>();
          for (const item of input.friendRemarks) {
            dedupedRemarks.set(item.uin, item.remark.trim());
          }
          for (const [uin, nextRemark] of dedupedRemarks.entries()) {
            const friend = friendByUin.get(uin);
            if (!friend) {
              notes.push(`QQ ${uin} 不在当前好友列表中，已跳过改备注`);
              continue;
            }
            const oldRemark = friend.remark.trim();
            if (oldRemark === nextRemark) continue;
            const displayName = sanitizeLabel(friendName(friend), String(uin));
            const fromStr = oldRemark || `无备注（昵称：${sanitizeLabel(friend.nickname, String(uin))}）`;
            const toStr = nextRemark || '清空备注';
            const id = `f-remark-${uin}`;
            actions.push({
              id,
              kind: 'friend-remark',
              uin,
              displayName,
              oldRemark,
              remark: nextRemark,
            });
            uiItems.push({
              id,
              section: 'friend-remarks',
              sectionTitle: '好友备注修改（QQ 服务端）',
              label: displayName,
              detail: `${fromStr} → ${toStr}`,
              meta: String(uin),
              peer: { scene: 'friend', uin },
              scope: 'server',
              destructive: nextRemark === '',
              defaultSelected: true,
            });
          }
        }

        // 4. Local group category structure changes
        const pendingGroupCreateIdByName = new Map<string, string>();
        const renamedGroupCatNames = new Map<string, string>();
        const deletedGroupCatIds = new Set<string>();

        if (input.groupCategories?.create) {
          const seenNames = new Set<string>();
          for (const rawName of input.groupCategories.create) {
            const name = rawName.trim();
            if (!name || seenNames.has(name)) continue;
            seenNames.add(name);
            if (groupCatByName.has(name)) {
              notes.push(`群聊分组「${name}」已存在，将直接复用`);
              continue;
            }
            const id = `gc-create-${actions.length}`;
            pendingGroupCreateIdByName.set(name, id);
            actions.push({ id, kind: 'group-cat-create', name });
            uiItems.push({
              id,
              section: 'group-categories',
              sectionTitle: '群聊分组（Cecilia 本地）',
              label: `新建群分组「${name}」`,
              scope: 'local',
              defaultSelected: true,
            });
          }
        }

        if (input.groupCategories?.rename) {
          for (const item of input.groupCategories.rename) {
            const existing = groupCatById.get(item.categoryId);
            if (!existing) {
              notes.push(`未找到群聊分组 ${item.categoryId}，已跳过重命名`);
              continue;
            }
            const nextName = item.name.trim();
            if (!nextName || nextName === existing.name) continue;
            const id = `gc-rename-${item.categoryId}`;
            renamedGroupCatNames.set(item.categoryId, nextName);
            actions.push({
              id,
              kind: 'group-cat-rename',
              categoryId: item.categoryId,
              oldName: existing.name,
              name: nextName,
            });
            uiItems.push({
              id,
              section: 'group-categories',
              sectionTitle: '群聊分组（Cecilia 本地）',
              label: `重命名群分组`,
              detail: `${existing.name} → ${nextName}`,
              scope: 'local',
              defaultSelected: true,
            });
          }
        }

        if (input.groupCategories?.delete) {
          const seenDel = new Set<string>();
          for (const catId of input.groupCategories.delete) {
            if (seenDel.has(catId)) continue;
            seenDel.add(catId);
            const existing = groupCatById.get(catId);
            if (!existing) {
              notes.push(`未找到群聊分组 ${catId}，已跳过删除`);
              continue;
            }
            const id = `gc-delete-${catId}`;
            deletedGroupCatIds.add(catId);
            actions.push({ id, kind: 'group-cat-delete', categoryId: catId, oldName: existing.name });
            uiItems.push({
              id,
              section: 'group-categories',
              sectionTitle: '群聊分组（Cecilia 本地）',
              label: `删除群分组「${existing.name}」`,
              detail: '原群聊将回到未分组',
              scope: 'local',
              destructive: true,
              defaultSelected: true,
            });
          }
        }

        if (input.groupCategories?.reorder && input.groupCategories.reorder.length > 0) {
          const uniqueOrder = Array.from(new Set(input.groupCategories.reorder));
          const namesPreview = uniqueOrder
            .map((cid) => renamedGroupCatNames.get(cid) ?? groupCatById.get(cid)?.name ?? cid)
            .join(' → ');
          const id = 'gc-reorder';
          actions.push({ id, kind: 'group-cat-reorder', categoryIds: uniqueOrder });
          uiItems.push({
            id,
            section: 'group-categories',
            sectionTitle: '群聊分组（Cecilia 本地）',
            label: '调整群聊分组顺序',
            detail: namesPreview,
            scope: 'local',
            defaultSelected: true,
          });
        }

        // 5. Incremental local group category assignments
        if (input.groupMoves && input.groupMoves.length > 0) {
          const dedupedMoves = new Map<number, (typeof input.groupMoves)[number]>();
          for (const m of input.groupMoves) dedupedMoves.set(m.groupUin, m);

          for (const move of dedupedMoves.values()) {
            const group = groupByUin.get(move.groupUin);
            if (!group) {
              notes.push(`群 ${move.groupUin} 不在当前群聊列表中，已跳过`);
              continue;
            }

            const currentCatId = groupCatState.assignments[String(move.groupUin)] ?? null;
            const currentCat = currentCatId ? groupCatById.get(currentCatId) : undefined;
            const fromLabel = currentCat?.name ?? '未分组';

            let targetCategoryId: string | null | undefined;
            let targetCategoryName: string;
            let dependsOnId: string | undefined;

            if (move.categoryId === null) {
              targetCategoryId = null;
              targetCategoryName = '未分组';
            } else if (typeof move.categoryId === 'string') {
              if (deletedGroupCatIds.has(move.categoryId)) {
                notes.push(`跳过将群「${sanitizeLabel(groupName(group), String(move.groupUin))}」移入待删除分组`);
                continue;
              }
              const existing = groupCatById.get(move.categoryId);
              if (!existing) {
                notes.push(
                  `未找到群聊分组 ${move.categoryId}，已跳过群 ${sanitizeLabel(groupName(group), String(move.groupUin))}`,
                );
                continue;
              }
              targetCategoryId = existing.id;
              targetCategoryName = renamedGroupCatNames.get(existing.id) ?? existing.name;
            } else if (move.categoryName) {
              const wantedName = move.categoryName.trim();
              const existing = groupCatByName.get(wantedName);
              if (existing && !deletedGroupCatIds.has(existing.id)) {
                targetCategoryId = existing.id;
                targetCategoryName = renamedGroupCatNames.get(existing.id) ?? existing.name;
              } else {
                const createItemId = pendingGroupCreateIdByName.get(wantedName);
                if (!createItemId) {
                  notes.push(
                    `目标群聊分组「${wantedName}」不存在且未在本批新建，已跳过群 ${sanitizeLabel(groupName(group), String(move.groupUin))}`,
                  );
                  continue;
                }
                targetCategoryName = wantedName;
                dependsOnId = createItemId;
              }
            } else {
              notes.push(`移动群 ${move.groupUin} 缺少目标分组 categoryId/categoryName，已跳过`);
              continue;
            }

            if (targetCategoryId !== undefined && (currentCat?.id ?? null) === targetCategoryId) {
              continue;
            }

            const displayName = sanitizeLabel(groupName(group), String(move.groupUin));
            const id = `g-move-${move.groupUin}`;
            actions.push({
              id,
              kind: 'group-move',
              groupUin: move.groupUin,
              displayName,
              fromLabel,
              targetCategoryId,
              targetCategoryName,
              dependsOnId,
            });
            uiItems.push({
              id,
              section: 'group-moves',
              sectionTitle: '群聊分组归类（Cecilia 本地）',
              label: displayName,
              detail: `${fromLabel} → ${targetCategoryName}`,
              meta: String(move.groupUin),
              peer: { scene: 'group', uin: move.groupUin },
              dependsOnId,
              scope: 'local',
              destructive: targetCategoryId === null,
              defaultSelected: true,
            });
          }
        }

        if (actions.length === 0) {
          const noteBlock = notes.length > 0 ? `\n说明：\n${notes.map((n) => `- ${n}`).join('\n')}` : '';
          return {
            executed: 0,
            skipped: 0,
            failed: 0,
            formatted: `所有目标联系人或分组均已处于期望状态，无需执行修改。${noteBlock}`,
          };
        }

        const hasServerChanges = uiItems.some((item) => item.scope === 'server');
        const defaultTitle =
          input.summary?.trim() ||
          `确认执行 ${actions.length} 项联系人整理操作${hasServerChanges ? '（含 QQ 服务端修改）' : '（仅本地）'}`;

        const decision = await options.requestBatchApproval({
          toolCallId,
          title: defaultTitle,
          batch: {
            summary: hasServerChanges
              ? '好友分组与备注改动会同步至 QQ 服务器，可先取消勾选不想执行的项目。'
              : '群聊分组仅保存在 Cecilia 本地，可按需勾选要执行的项目。',
            ...(notes.length > 0 ? { notes } : {}),
            items: uiItems,
          },
          signal: abortSignal,
        });

        if (!decision.approved) {
          return {
            executed: 0,
            skipped: actions.length,
            failed: 0,
            rejected: true,
            formatted:
              '用户已拒绝本次联系人修改请求，未执行任何写操作。请尊重用户的决定，不要在未经要求的情况下重复提交。',
          };
        }

        const approvedSet = new Set(decision.approvedItemIds);
        const executedLines: string[] = [];
        const skippedByUserLines: string[] = [];
        const failedLines: string[] = [];

        const createdFriendCatIds = new Map<string, number>();
        const createdGroupCatIds = new Map<string, string>();

        const isApproved = (id: string, dependsOnId?: string): boolean => {
          if (!approvedSet.has(id)) return false;
          if (dependsOnId && !approvedSet.has(dependsOnId)) return false;
          return true;
        };

        // Phase A: Server friend category structure (sequential)
        for (const action of actions) {
          if (
            action.kind !== 'friend-cat-create' &&
            action.kind !== 'friend-cat-rename' &&
            action.kind !== 'friend-cat-delete' &&
            action.kind !== 'friend-cat-reorder'
          ) {
            continue;
          }
          if (!isApproved(action.id)) {
            if (action.kind === 'friend-cat-create') skippedByUserLines.push(`新建好友分组「${action.name}」`);
            else if (action.kind === 'friend-cat-rename')
              skippedByUserLines.push(`重命名好友分组 #${action.categoryId}`);
            else if (action.kind === 'friend-cat-delete') skippedByUserLines.push(`删除好友分组「${action.oldName}」`);
            else skippedByUserLines.push('调整好友分组顺序');
            continue;
          }
          try {
            if (action.kind === 'friend-cat-create') {
              const created = await ctx.contacts.createFriendCategory(action.name, abortSignal);
              createdFriendCatIds.set(action.name, created.id);
              executedLines.push(`已新建好友分组「${created.name}」(#${created.id})`);
            } else if (action.kind === 'friend-cat-rename') {
              await ctx.contacts.renameFriendCategory(action.categoryId, action.name, abortSignal);
              executedLines.push(`已重命名好友分组 #${action.categoryId}：${action.oldName} → ${action.name}`);
            } else if (action.kind === 'friend-cat-delete') {
              await ctx.contacts.deleteFriendCategory(action.categoryId, abortSignal);
              executedLines.push(`已删除好友分组「${action.oldName}」(#${action.categoryId})`);
            } else {
              await ctx.contacts.reorderFriendCategories(action.categoryIds, abortSignal);
              executedLines.push('已更新好友分组顺序');
            }
          } catch (error) {
            failedLines.push(`好友分组操作失败 (${action.id}): ${formatErr(error)}`);
          }
        }

        // Phase B: Friend moves (bounded concurrency 4)
        const friendMoveActions = actions.filter(
          (a): a is Extract<PlannedAction, { kind: 'friend-move' }> => a.kind === 'friend-move',
        );
        const runnableFriendMoves: Array<{
          action: Extract<PlannedAction, { kind: 'friend-move' }>;
          resolvedCategoryId: number;
        }> = [];

        for (const action of friendMoveActions) {
          if (!isApproved(action.id, action.dependsOnId)) {
            skippedByUserLines.push(`移动好友 ${action.displayName} (${action.uin}) → ${action.targetCategoryName}`);
            continue;
          }
          const resolvedId = action.targetCategoryId ?? createdFriendCatIds.get(action.targetCategoryName);
          if (resolvedId === undefined) {
            failedLines.push(
              `移动好友 ${action.displayName} (${action.uin}) 失败：目标分组「${action.targetCategoryName}」未创建成功`,
            );
            continue;
          }
          runnableFriendMoves.push({ action, resolvedCategoryId: resolvedId });
        }

        await runWithConcurrency(runnableFriendMoves, 4, async ({ action, resolvedCategoryId }) => {
          try {
            await ctx.contacts.setFriendCategory(action.uin, resolvedCategoryId, abortSignal);
            executedLines.push(
              `已移动好友 ${action.displayName} (${action.uin})：${action.fromLabel} → ${action.targetCategoryName}`,
            );
          } catch (error) {
            failedLines.push(`移动好友 ${action.displayName} (${action.uin}) 失败：${formatErr(error)}`);
          }
        });

        // Phase C: Friend remarks (bounded concurrency 4)
        const remarkActions = actions.filter(
          (a): a is Extract<PlannedAction, { kind: 'friend-remark' }> => a.kind === 'friend-remark',
        );
        const runnableRemarks: Extract<PlannedAction, { kind: 'friend-remark' }>[] = [];
        for (const action of remarkActions) {
          if (!isApproved(action.id)) {
            skippedByUserLines.push(`修改备注 ${action.displayName} (${action.uin})`);
            continue;
          }
          runnableRemarks.push(action);
        }

        await runWithConcurrency(runnableRemarks, 4, async (action) => {
          try {
            await ctx.contacts.setFriendRemark(action.uin, action.remark, abortSignal);
            executedLines.push(
              action.remark
                ? `已设置好友备注 ${action.displayName} (${action.uin}) → ${action.remark}`
                : `已清空好友备注 ${action.displayName} (${action.uin})`,
            );
          } catch (error) {
            failedLines.push(`修改好友备注 ${action.displayName} (${action.uin}) 失败：${formatErr(error)}`);
          }
        });

        // Phase D: Local group category structure (sequential)
        for (const action of actions) {
          if (
            action.kind !== 'group-cat-create' &&
            action.kind !== 'group-cat-rename' &&
            action.kind !== 'group-cat-delete' &&
            action.kind !== 'group-cat-reorder'
          ) {
            continue;
          }
          if (!isApproved(action.id)) {
            if (action.kind === 'group-cat-create') skippedByUserLines.push(`新建群分组「${action.name}」`);
            else if (action.kind === 'group-cat-rename') skippedByUserLines.push(`重命名群分组「${action.oldName}」`);
            else if (action.kind === 'group-cat-delete') skippedByUserLines.push(`删除群分组「${action.oldName}」`);
            else skippedByUserLines.push('调整群分组顺序');
            continue;
          }
          try {
            if (action.kind === 'group-cat-create') {
              const nextState = await ctx.contacts.createGroupCategory(action.name, abortSignal);
              const created = nextState.categories.find((c) => c.name === action.name);
              if (created) createdGroupCatIds.set(action.name, created.id);
              executedLines.push(`已新建群分组「${action.name}」`);
            } else if (action.kind === 'group-cat-rename') {
              await ctx.contacts.renameGroupCategory(action.categoryId, action.name, abortSignal);
              executedLines.push(`已重命名群分组：${action.oldName} → ${action.name}`);
            } else if (action.kind === 'group-cat-delete') {
              await ctx.contacts.deleteGroupCategory(action.categoryId, abortSignal);
              executedLines.push(`已删除群分组「${action.oldName}」`);
            } else {
              await ctx.contacts.reorderGroupCategories(action.categoryIds, abortSignal);
              executedLines.push('已更新群分组顺序');
            }
          } catch (error) {
            failedLines.push(`群分组操作失败 (${action.id}): ${formatErr(error)}`);
          }
        }

        // Phase E: Local group moves (sequential to preserve atomic local JSON writes)
        const groupMoveActions = actions.filter(
          (a): a is Extract<PlannedAction, { kind: 'group-move' }> => a.kind === 'group-move',
        );
        for (const action of groupMoveActions) {
          if (!isApproved(action.id, action.dependsOnId)) {
            skippedByUserLines.push(`移动群 ${action.displayName} (${action.groupUin}) → ${action.targetCategoryName}`);
            continue;
          }
          const resolvedId =
            action.targetCategoryId !== undefined
              ? action.targetCategoryId
              : createdGroupCatIds.get(action.targetCategoryName);
          if (resolvedId === undefined) {
            failedLines.push(
              `移动群 ${action.displayName} (${action.groupUin}) 失败：目标群分组「${action.targetCategoryName}」未创建成功`,
            );
            continue;
          }
          try {
            await ctx.contacts.setGroupCategory(action.groupUin, resolvedId, abortSignal);
            executedLines.push(
              `已移动群 ${action.displayName} (${action.groupUin})：${action.fromLabel} → ${action.targetCategoryName}`,
            );
          } catch (error) {
            failedLines.push(`移动群 ${action.displayName} (${action.groupUin}) 失败：${formatErr(error)}`);
          }
        }

        const reportLines: string[] = [
          `执行完成：成功 ${executedLines.length} 项 | 用户取消勾选 ${skippedByUserLines.length} 项 | 失败 ${failedLines.length} 项`,
        ];
        if (executedLines.length > 0) {
          reportLines.push('', '## 已执行', ...executedLines.map((l) => `- ${l}`));
        }
        if (skippedByUserLines.length > 0) {
          reportLines.push('', '## 用户未勾选（已跳过）', ...skippedByUserLines.map((l) => `- ${l}`));
        }
        if (failedLines.length > 0) {
          reportLines.push('', '## 执行失败', ...failedLines.map((l) => `- ${l}`));
        }
        if (notes.length > 0) {
          reportLines.push('', '## 预检说明', ...notes.map((l) => `- ${l}`));
        }

        return {
          executed: executedLines.length,
          skipped: skippedByUserLines.length,
          failed: failedLines.length,
          formatted: reportLines.join('\n'),
        };
      },
      toModelOutput: ({ output }) => ({ type: 'text', value: output.formatted }),
    }),
  };
}

export function summarizeContactWriteResult(output: unknown): string {
  if (!output || typeof output !== 'object') return '已完成';
  const obj = output as Record<string, unknown>;
  if (obj.rejected === true) return '用户已拒绝修改';
  const executed = Number(obj.executed ?? 0);
  const skipped = Number(obj.skipped ?? 0);
  const failed = Number(obj.failed ?? 0);
  const parts: string[] = [`已执行 ${executed} 项`];
  if (skipped > 0) parts.push(`跳过 ${skipped} 项`);
  if (failed > 0) parts.push(`失败 ${failed} 项`);
  return parts.join('，');
}
