import { KNOWLEDGE_MAX_VECTOR_DIMENSION, knowledgeCosineSimilarity } from './localVectorIndex'

it.each([
  { left: [3, 4], right: [10, 0], expected: 0.6 },
  { left: [-3, -4], right: [-30, -40], expected: 1 },
  { left: [0, 2], right: [3, 0], expected: 0 },
  { left: [1, 0], right: [-1, 0], expected: 0 },
])('scores finite vector directions without requiring unit magnitude: $left / $right', ({ left, right, expected }) => {
  const before = [left.slice(), right.slice()]
  expect(knowledgeCosineSimilarity(left, right)).toBeCloseTo(expected, 12)
  expect(knowledgeCosineSimilarity(right, left)).toBeCloseTo(expected, 12)
  expect([left, right]).toEqual(before)
})

it.each([Number.MIN_VALUE, 1e-300, 1e300, Number.MAX_VALUE])(
  'retains direction at magnitude %s without underflow or overflow', magnitude => {
    expect(knowledgeCosineSimilarity([magnitude, 0], [magnitude, magnitude])).toBeCloseTo(Math.SQRT1_2, 12)
    expect(knowledgeCosineSimilarity([magnitude, magnitude], [magnitude, magnitude])).toBe(1)
  },
)

it.each([
  { left: [], right: [] },
  { left: [0, 0], right: [1, 2] },
  { left: [1, 2], right: [0, 0] },
  { left: [1], right: [1, 2] },
  { left: [NaN, 1], right: [1, 1] },
  { left: [1, 1], right: [Infinity, 1] },
  { left: [1, -Infinity], right: [1, 1] },
  { left: Array(KNOWLEDGE_MAX_VECTOR_DIMENSION + 1).fill(1), right: Array(KNOWLEDGE_MAX_VECTOR_DIMENSION + 1).fill(1) },
])('returns zero for invalid or zero-length directions (case %#)', ({ left, right }) => {
  expect(knowledgeCosineSimilarity(left, right)).toBe(0)
})

it('scores the supported maximum dimension without changing the vectors', () => {
  const left = Array(KNOWLEDGE_MAX_VECTOR_DIMENSION).fill(1)
  const right = Array.from({ length: KNOWLEDGE_MAX_VECTOR_DIMENSION }, (_, index) => index % 2)
  expect(knowledgeCosineSimilarity(left, right)).toBeCloseTo(Math.SQRT1_2, 12)
  expect(left.every(value => value === 1)).toBe(true)
  expect(right.every((value, index) => value === index % 2)).toBe(true)
})
