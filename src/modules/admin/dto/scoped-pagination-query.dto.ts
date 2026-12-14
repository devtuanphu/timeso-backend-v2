import { IsOptional, IsUUID } from 'class-validator';
import { PaginationQueryDto } from './pagination-query.dto';

/**
 * Pagination + search + status, plus an optional `storeId` scope. Shared by the
 * employees and job-applications lists, which both filter by store.
 */
export class ScopedPaginationQueryDto extends PaginationQueryDto {
  @IsOptional()
  @IsUUID()
  storeId?: string;
}
