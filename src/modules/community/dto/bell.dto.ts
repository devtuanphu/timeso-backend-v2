import { IsBoolean } from 'class-validator';

/** PUT /community/accounts/:accountId/follow/bell. Bật chuông khi chưa theo dõi sẽ tạo follow. */
export class BellDto {
  @IsBoolean()
  on: boolean;
}
