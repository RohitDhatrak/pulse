import { expect, it } from "vitest"
import { flaggedCopy } from "./flaggedCopy"

it("agrees with one vital, two and three", () => {
  expect(flaggedCopy({ count: 1, names: ["Respiratory rate"] })).toEqual({
    title: "1 vital outside your normal range",
    body: "Respiratory rate is outside your usual range. This can be an early sign of illness or heavy strain.",
  })
  expect(flaggedCopy({ count: 2, names: ["A", "B"] })).toMatchObject({ title: "2 vitals outside your normal range", body: expect.stringMatching(/^A and B are /) })
  expect(flaggedCopy({ count: 3, names: ["A", "B", "C"] }).body).toMatch(/^A, B and C are /)
})
