import type { Response } from "express";

export interface PaginationMeta {
  page: number;
  limit: number;
  totalRecords: number;
  totalPages: number;
  hasNextPage: boolean;
  hasPreviousPage: boolean;
}

export interface ParsedTableQuery<T extends string = string> {
  page: number;
  limit: number;
  skip: number;
  take: number;
  search?: string;
  sortBy: T;
  sortOrder: "asc" | "desc";
  orderBy: Array<Record<string, "asc" | "desc">>;
  dateFrom?: Date;
  dateTo?: Date;
}

export function parseTableQuery<T extends string>(
  query: Record<string, unknown>,
  allowedSortFields: readonly T[],
  defaultSortField: T,
  defaultSortOrder: "asc" | "desc" = "desc",
  maxLimit = 100,
): ParsedTableQuery<T> {
  const rawPage = Number(query.page);
  const page = Number.isFinite(rawPage) && rawPage >= 1 ? Math.floor(rawPage) : 1;

  const rawLimit = Number(query.limit);
  const limit =
    Number.isFinite(rawLimit) && rawLimit >= 1
      ? Math.min(Math.floor(rawLimit), maxLimit)
      : 10;

  const rawSearch = typeof query.search === "string" ? query.search.trim().slice(0, 100) : "";
  const search = rawSearch.length > 0 ? rawSearch : undefined;

  const rawSortBy = typeof query.sortBy === "string" ? query.sortBy : "";
  const sortBy = (allowedSortFields as readonly string[]).includes(rawSortBy)
    ? (rawSortBy as T)
    : defaultSortField;

  const rawOrder = typeof query.sortOrder === "string" ? query.sortOrder.toLowerCase() : "";
  const sortOrder: "asc" | "desc" =
    rawOrder === "asc" || rawOrder === "desc" ? rawOrder : defaultSortOrder;

  let dateFrom: Date | undefined;
  if (typeof query.dateFrom === "string" && query.dateFrom.trim()) {
    const d = new Date(query.dateFrom);
    if (!Number.isNaN(d.getTime())) dateFrom = d;
  }

  let dateTo: Date | undefined;
  if (typeof query.dateTo === "string" && query.dateTo.trim()) {
    const d = new Date(query.dateTo);
    if (!Number.isNaN(d.getTime())) {
      d.setUTCHours(23, 59, 59, 999);
      dateTo = d;
    }
  }

  const orderBy: Array<Record<string, "asc" | "desc">> = [{ [sortBy]: sortOrder }];
  if (sortBy !== "id") {
    orderBy.push({ id: "asc" });
  }

  return {
    page,
    limit,
    skip: (page - 1) * limit,
    take: limit,
    search,
    sortBy,
    sortOrder,
    orderBy,
    dateFrom,
    dateTo,
  };
}

export function buildPaginationMeta(
  page: number,
  limit: number,
  totalRecords: number,
): PaginationMeta {
  const totalPages = Math.max(1, Math.ceil(totalRecords / limit));
  return {
    page,
    limit,
    totalRecords,
    totalPages,
    hasNextPage: page < totalPages,
    hasPreviousPage: page > 1,
  };
}

export function sendPaginated<T>(
  res: Response,
  data: T[],
  pagination: PaginationMeta,
  message = "Success",
) {
  return res.status(200).json({
    success: true,
    message,
    data,
    pagination,
  });
}
