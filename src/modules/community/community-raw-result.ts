/**
 * Chuẩn hoá kết quả của một câu GHI thô (UPDATE/DELETE) chạy qua
 * `EntityManager.query()` / `DataSource.query()`.
 *
 * Trên PostgreSQL, với `useStructuredResult` mặc định là false, TypeORM trả về
 * `[rows, affectedCount]` cho UPDATE/DELETE (KỂ CẢ khi có RETURNING), còn
 * INSERT/SELECT trả về mảng hàng phẳng
 * (`node_modules/typeorm/driver/postgres/PostgresQueryRunner.js` ~L198-206).
 * Vì vậy đọc trực tiếp `.length` của kết quả UPDATE/DELETE luôn ra 2.
 *
 * Hàm này trả về đúng mảng HÀNG, dung nạp cả hai hình dạng:
 *   - `[rows, count]`  (rows là mảng, count là number)  → trả `rows`
 *   - mảng hàng phẳng  (INSERT/SELECT hoặc mảng rỗng)   → trả nguyên mảng
 */
export function rawWriteRows<T = Record<string, unknown>>(result: unknown): T[] {
  if (
    Array.isArray(result) &&
    result.length === 2 &&
    Array.isArray(result[0]) &&
    typeof result[1] === 'number'
  ) {
    return result[0] as T[];
  }
  if (Array.isArray(result)) {
    return result as T[];
  }
  return [];
}
