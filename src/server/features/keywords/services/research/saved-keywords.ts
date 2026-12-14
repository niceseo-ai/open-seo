import { KeywordResearchRepository } from "@/server/features/keywords/repositories/KeywordResearchRepository";
import { jsonCodec } from "@/shared/json";
import type {
  DeleteSavedKeywordTagInput,
  ExportSavedKeywordsInput,
  GetSavedKeywordsInput,
  RemoveSavedKeywordsInput,
  ResolvedSaveKeywordsInput,
  UpdateSavedKeywordTagInput,
  UpdateSavedKeywordTagsInput,
} from "@/types/schemas/keywords";
import type {
  MonthlySearch,
  SavedKeywordRow,
  SavedKeywordTagSummary,
} from "@/types/keywords";
import { normalizeKeyword } from "./helpers";
import { z } from "zod";

const monthlySearchSchema = z.object({
  year: z.number().int().positive(),
  month: z.number().int().min(1).max(12),
  searchVolume: z.number().int().nonnegative(),
});

const monthlySearchesCodec = jsonCodec(z.array(monthlySearchSchema));

type SavedMetric = NonNullable<ResolvedSaveKeywordsInput["metrics"]>[number];

function preferIntent(
  current: SavedMetric["intent"],
  incoming: SavedMetric["intent"],
) {
  if (current && current !== "unknown") return current;
  if (incoming && incoming !== "unknown") return incoming;
  return current ?? incoming;
}

/** Keep the first measured value, including 0, and fill only real gaps. */
function mergeSavedMetric(
  current: SavedMetric,
  incoming: SavedMetric,
): SavedMetric {
  return {
    keyword: current.keyword,
    searchVolume: current.searchVolume ?? incoming.searchVolume,
    cpc: current.cpc ?? incoming.cpc,
    competition: current.competition ?? incoming.competition,
    keywordDifficulty: current.keywordDifficulty ?? incoming.keywordDifficulty,
    intent: preferIntent(current.intent, incoming.intent),
    monthlySearches:
      current.monthlySearches && current.monthlySearches.length > 0
        ? current.monthlySearches
        : (incoming.monthlySearches ?? current.monthlySearches),
  };
}

function parseMonthlySearches(payload: string | null): MonthlySearch[] {
  if (!payload) return [];
  const result = monthlySearchesCodec.safeParse(payload);
  return result.success ? result.data : [];
}

export async function saveKeywords(input: ResolvedSaveKeywordsInput) {
  const normalizedKeywords = [
    ...new Set(
      input.keywords.map(normalizeKeyword).filter((kw) => kw.length > 0),
    ),
  ];

  const allowedKeywords = new Set(normalizedKeywords);
  const metricByKeyword = new Map<string, SavedMetric>();
  for (const metric of input.metrics ?? []) {
    const keyword = normalizeKeyword(metric.keyword);
    if (!keyword || !allowedKeywords.has(keyword)) continue;
    const normalizedMetric = { ...metric, keyword };
    const existing = metricByKeyword.get(keyword);
    metricByKeyword.set(
      keyword,
      existing
        ? mergeSavedMetric(existing, normalizedMetric)
        : normalizedMetric,
    );
  }

  if (metricByKeyword.size > 0) {
    await Promise.all(
      normalizedKeywords.map(async (keyword) => {
        const metric = metricByKeyword.get(keyword);
        if (!metric) return;

        await KeywordResearchRepository.upsertKeywordMetric({
          projectId: input.projectId,
          keyword,
          locationCode: input.locationCode,
          languageCode: input.languageCode,
          searchVolume: metric.searchVolume ?? null,
          cpc: metric.cpc ?? null,
          competition: metric.competition ?? null,
          keywordDifficulty: metric.keywordDifficulty ?? null,
          intent: metric.intent ?? null,
          monthlySearchesJson: JSON.stringify(metric.monthlySearches ?? []),
        });
      }),
    );
  }

  const savedRows = await KeywordResearchRepository.saveKeywordsToProject({
    projectId: input.projectId,
    keywords: normalizedKeywords,
    locationCode: input.locationCode,
    languageCode: input.languageCode,
  });
  const savedKeywordIds = savedRows.map((row) => row.id);

  if (input.tagMode === "replace") {
    const replacementTags = input.tags ?? [];
    if (replacementTags.length === 0) {
      throw new Error("Replacement tags are required when tagMode is replace.");
    }
    await KeywordResearchRepository.replaceTagsForSavedKeywords({
      projectId: input.projectId,
      savedKeywordIds,
      tagNames: replacementTags,
    });
  } else if ((input.tags?.length ?? 0) > 0) {
    await KeywordResearchRepository.addTagsToSavedKeywords({
      projectId: input.projectId,
      savedKeywordIds,
      tagNames: input.tags ?? [],
    });
  }

  return {
    success: true,
    savedKeywordIds,
  };
}

export async function getSavedKeywords(input: GetSavedKeywordsInput): Promise<{
  rows: SavedKeywordRow[];
  totalCount: number;
  tags: SavedKeywordTagSummary[];
}> {
  const result = await KeywordResearchRepository.listSavedKeywordsByProject({
    projectId: input.projectId,
    search: input.search,
    includeTerms: input.includeTerms,
    excludeTerms: input.excludeTerms,
    minVolume: input.minVolume,
    maxVolume: input.maxVolume,
    minCpc: input.minCpc,
    maxCpc: input.maxCpc,
    minDifficulty: input.minDifficulty,
    maxDifficulty: input.maxDifficulty,
    tagIds: input.tagIds,
    tagNames: input.tagNames,
    page: input.page,
    pageSize: input.pageSize,
    sort: input.sort,
    order: input.order,
  });

  return {
    rows: mapSavedKeywordRows(result.rows),
    totalCount: result.totalCount,
    tags: mapSavedKeywordTags(result.tags),
  };
}

export async function exportSavedKeywords(
  input: ExportSavedKeywordsInput,
): Promise<{ rows: SavedKeywordRow[] }> {
  const result = await KeywordResearchRepository.listSavedKeywordsByProject({
    projectId: input.projectId,
    search: input.search,
    includeTerms: input.includeTerms,
    excludeTerms: input.excludeTerms,
    minVolume: input.minVolume,
    maxVolume: input.maxVolume,
    minCpc: input.minCpc,
    maxCpc: input.maxCpc,
    minDifficulty: input.minDifficulty,
    maxDifficulty: input.maxDifficulty,
    tagIds: input.tagIds,
    tagNames: input.tagNames,
    sort: input.sort,
    order: input.order,
  });

  return { rows: mapSavedKeywordRows(result.rows) };
}

export async function updateSavedKeywordTags(
  input: UpdateSavedKeywordTagsInput,
) {
  const addResult =
    (input.addTags?.length ?? 0) > 0
      ? await KeywordResearchRepository.addTagsToSavedKeywords({
          projectId: input.projectId,
          savedKeywordIds: input.savedKeywordIds,
          tagNames: input.addTags ?? [],
        })
      : { savedKeywordCount: 0, tags: [] };

  const removeResult =
    (input.removeTagIds?.length ?? 0) > 0
      ? await KeywordResearchRepository.removeTagsFromSavedKeywords({
          projectId: input.projectId,
          savedKeywordIds: input.savedKeywordIds,
          tagIds: input.removeTagIds ?? [],
        })
      : { removedCount: 0, savedKeywordCount: 0, tags: [] };

  return {
    success: true,
    taggedCount: Math.max(
      addResult.savedKeywordCount,
      removeResult.savedKeywordCount,
    ),
    addedTags: addResult.tags.map((tag) => ({
      id: tag.id,
      name: tag.name,
      normalizedName: tag.normalizedName,
      color: tag.color ?? null,
    })),
    removedTagIds: removeResult.tags.map((tag) => tag.id),
    removedAssignments: removeResult.removedCount,
  };
}

function mapSavedKeywordRows(
  rows: Awaited<
    ReturnType<typeof KeywordResearchRepository.listSavedKeywordsByProject>
  >["rows"],
): SavedKeywordRow[] {
  return rows.map(({ row, metric, tags }) => ({
    id: row.id,
    projectId: row.projectId,
    keyword: row.keyword,
    locationCode: row.locationCode,
    languageCode: row.languageCode,
    createdAt: row.createdAt,
    searchVolume: metric?.searchVolume ?? null,
    cpc: metric?.cpc ?? null,
    competition: metric?.competition ?? null,
    keywordDifficulty: metric?.keywordDifficulty ?? null,
    intent: metric?.intent ?? null,
    monthlySearches: parseMonthlySearches(metric?.monthlySearches ?? null),
    fetchedAt: metric?.fetchedAt ?? null,
    tags: tags.map((tag) => ({
      id: tag.id,
      name: tag.name,
      normalizedName: tag.normalizedName,
      color: tag.color ?? null,
    })),
  }));
}

function mapSavedKeywordTags(
  tags: Awaited<
    ReturnType<typeof KeywordResearchRepository.listSavedKeywordsByProject>
  >["tags"],
): SavedKeywordTagSummary[] {
  return tags.map((tag) => ({
    id: tag.id,
    name: tag.name,
    normalizedName: tag.normalizedName,
    color: tag.color ?? null,
    keywordCount: tag.keywordCount,
  }));
}

export async function updateSavedKeywordTag(input: UpdateSavedKeywordTagInput) {
  const updated = await KeywordResearchRepository.updateSavedKeywordTag({
    projectId: input.projectId,
    tagId: input.tagId,
    name: input.name,
    color: input.color,
  });
  if (!updated) return { success: false as const };
  return {
    success: true as const,
    tag: {
      id: updated.id,
      name: updated.name,
      normalizedName: updated.normalizedName,
      color: updated.color ?? null,
    },
  };
}

export async function deleteSavedKeywordTag(input: DeleteSavedKeywordTagInput) {
  const result = await KeywordResearchRepository.deleteSavedKeywordTag({
    projectId: input.projectId,
    tagId: input.tagId,
  });
  if (result.status === "in_use") {
    throw new TagInUseError(result.assignmentCount);
  }
  return { success: result.status === "deleted" };
}

class TagInUseError extends Error {
  readonly code = "TAG_IN_USE" as const;
  constructor(readonly assignmentCount: number) {
    super(
      `Tag is attached to ${assignmentCount} keyword${assignmentCount === 1 ? "" : "s"}. Remove the tag from those keywords first.`,
    );
    this.name = "TagInUseError";
  }
}

export async function removeSavedKeywords(
  projectId: string,
  input: RemoveSavedKeywordsInput,
) {
  const deletedCount = await KeywordResearchRepository.removeSavedKeywords(
    input.savedKeywordIds,
    projectId,
  );
  return { success: true, deletedCount };
}
