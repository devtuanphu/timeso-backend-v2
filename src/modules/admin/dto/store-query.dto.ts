import { IsIn, IsOptional } from 'class-validator';
import { PaginationQueryDto } from './pagination-query.dto';

export const STORE_SORTS = ['newest', 'employees', 'activity'] as const;
export type StoreSort = (typeof STORE_SORTS)[number];

/** Store list query: pagination + search + status, plus an ordering choice. */
export class StoreQueryDto extends PaginationQueryDto {
  @IsOptional()
  @IsIn(STORE_SORTS)
  sort?: StoreSort = 'newest';
}
