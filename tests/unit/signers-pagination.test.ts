import { describe, expect, it } from "vitest"
import {
  SIGNERS_DEFAULT_PAGE_SIZE,
  SIGNERS_MAX_PAGE_SIZE,
  parsePageSearchParam,
  parseSignerStatusFilter,
  parseStrictPositiveInt,
  resolvePaginationBounds,
} from "@/lib/admin/signers-pagination"

describe("parseStrictPositiveInt", () => {
  it("accepts canonical positive integers", () => {
    expect(parseStrictPositiveInt("1")).toBe(1)
    expect(parseStrictPositiveInt("50")).toBe(50)
    expect(parseStrictPositiveInt("1000")).toBe(1000)
  })

  it("rejects empty, zero, negative, leading-zero, and non-numeric strings", () => {
    for (const bad of [
      null,
      "",
      "0",
      "-1",
      "01",
      "1.5",
      "1e2",
      " 2",
      "2 ",
      "abc",
      "999999999999999999999",
    ]) {
      expect(parseStrictPositiveInt(bad)).toBeNull()
    }
  })
})

describe("parsePageSearchParam", () => {
  it("falls back to 1 when missing or invalid", () => {
    expect(parsePageSearchParam(undefined)).toBe(1)
    expect(parsePageSearchParam(null)).toBe(1)
    expect(parsePageSearchParam("")).toBe(1)
    expect(parsePageSearchParam("0")).toBe(1)
    expect(parsePageSearchParam("-3")).toBe(1)
    expect(parsePageSearchParam("nope")).toBe(1)
    expect(parsePageSearchParam(["bad", "2"])).toBe(1)
  })

  it("returns parsed positive integers including first element of arrays", () => {
    expect(parsePageSearchParam("3")).toBe(3)
    expect(parsePageSearchParam(["4", "9"])).toBe(4)
  })
})

describe("parseSignerStatusFilter", () => {
  it("defaults null to all and accepts known statuses", () => {
    expect(parseSignerStatusFilter(null)).toBe("all")
    expect(parseSignerStatusFilter("all")).toBe("all")
    expect(parseSignerStatusFilter("current")).toBe("current")
    expect(parseSignerStatusFilter("outdated")).toBe("outdated")
  })

  it("rejects empty and unknown statuses", () => {
    expect(parseSignerStatusFilter("")).toBeNull()
    expect(parseSignerStatusFilter("CURRENT")).toBeNull()
    expect(parseSignerStatusFilter("invalid")).toBeNull()
  })
})

describe("resolvePaginationBounds", () => {
  it("uses default page=1 and pageSize=50", () => {
    expect(resolvePaginationBounds({ totalItems: 120 })).toEqual({
      page: 1,
      pageSize: SIGNERS_DEFAULT_PAGE_SIZE,
      totalItems: 120,
      totalPages: 3,
      offset: 0,
    })
  })

  it("clamps pageSize to [1, SIGNERS_MAX_PAGE_SIZE]", () => {
    expect(resolvePaginationBounds({ pageSize: 500, totalItems: 250 })).toEqual({
      page: 1,
      pageSize: SIGNERS_MAX_PAGE_SIZE,
      totalItems: 250,
      totalPages: 3,
      offset: 0,
    })
    expect(resolvePaginationBounds({ pageSize: 0, totalItems: 5 })).toEqual({
      page: 1,
      pageSize: 1,
      totalItems: 5,
      totalPages: 5,
      offset: 0,
    })
  })

  it("clamps page to [1, totalPages] and handles empty results", () => {
    expect(resolvePaginationBounds({ page: 99, pageSize: 50, totalItems: 62 })).toEqual({
      page: 2,
      pageSize: 50,
      totalItems: 62,
      totalPages: 2,
      offset: 50,
    })
    expect(resolvePaginationBounds({ page: -4, pageSize: 50, totalItems: 62 })).toEqual({
      page: 1,
      pageSize: 50,
      totalItems: 62,
      totalPages: 2,
      offset: 0,
    })
    expect(resolvePaginationBounds({ page: 5, pageSize: 50, totalItems: 0 })).toEqual({
      page: 1,
      pageSize: 50,
      totalItems: 0,
      totalPages: 1,
      offset: 0,
    })
  })
})
