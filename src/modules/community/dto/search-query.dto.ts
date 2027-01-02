import { Type } from 'class-transformer';
import { IsInt, IsOptional, IsString, Max, MaxLength, Min } from 'class-validator';

/**
 * Tìm kiếm tài khoản: `q` tuỳ chọn (rỗng → 30 tài khoản theo dõi gần nhất). Độ
 * dài sau cắt khoảng trắng được kiểm trong service (2..50) để trả 400 đúng mã.
 */
export class SearchAccountsQueryDto {
  @IsOptional()
  @IsString()
  @MaxLength(100)
  q?: string;
}

/** Tìm kiếm bài: `q` bắt buộc hợp lệ (service kiểm 2..100) + con trỏ keyset. */
export class SearchPostsQueryDto {
  @IsOptional()
  @IsString()
  @MaxLength(200)
  q?: string;

  @IsOptional()
  @IsString()
  cursor?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(30)
  limit?: number;
}
