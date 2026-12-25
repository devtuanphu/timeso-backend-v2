import { Controller, Get, Param, Res, NotFoundException } from '@nestjs/common';
import { ApiTags, ApiOperation } from '@nestjs/swagger';
import { isUUID } from 'class-validator';
import type { Response } from 'express';

import { StoreStatus } from './entities/store.entity';
import { JobPostingService } from './job-posting.service';
import {
  RECRUITMENT_PAGE_CSP,
  renderRecruitmentNotFound,
  renderRecruitmentPage,
} from './recruitment-page';
import { StoresService } from './stores.service';

/** Số tin hiện trên trang tuyển dụng công khai; phần còn lại xem trong app. */
const PUBLIC_POSTING_LIMIT = 20;

/**
 * Public controller for store resources that don't require authentication.
 * Useful for resources accessed via browser (e.g. QR download via Linking.openURL)
 */
@ApiTags('Cửa hàng - Public')
@Controller('stores')
export class StoresPublicController {
  constructor(
    private readonly storesService: StoresService,
    private readonly jobPostingService: JobPostingService,
  ) {}

  /**
   * Trang mở ra khi quét mã trên bảng tuyển dụng A5. Chỉ lộ tên, ảnh, địa chỉ
   * quán và các tin đang mở — không số điện thoại, email hay thông tin chủ.
   */
  @Get(':id/tuyen-dung')
  @ApiOperation({ summary: 'Trang tuyển dụng công khai của cửa hàng (HTML)' })
  async recruitmentPage(@Param('id') id: string, @Res() res: Response) {
    res.set({
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Security-Policy': RECRUITMENT_PAGE_CSP,
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
    });
    const store = isUUID(id) ? await this.storesService.findById(id) : null;
    if (!store || store.status !== StoreStatus.ACTIVE) {
      res.status(404).send(renderRecruitmentNotFound());
      return;
    }
    const { items, hasMore } = await this.jobPostingService.listOpenForStaff(id, {
      page: 1,
      limit: PUBLIC_POSTING_LIMIT,
    });
    res.send(renderRecruitmentPage(store, items, hasMore));
  }

  @Get(':id/qr-download')
  @ApiOperation({ summary: 'Tải mã QR cửa hàng dưới dạng ảnh PNG (public, không cần auth)' })
  async downloadStoreQR(
    @Param('id') id: string,
    @Res() res: any,
  ) {
    const store = await this.storesService.findById(id);
    if (!store || !store.qrCode) {
      throw new NotFoundException('QR code not found for this store');
    }

    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { join } = require('path');
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const fs = require('fs');
    const filePath = join(process.cwd(), store.qrCode);

    if (!fs.existsSync(filePath)) {
      throw new NotFoundException('QR image file not found');
    }

    const fileName = `QR-${store.name || 'store'}.png`;
    res.set({
      'Content-Type': 'image/png',
      'Content-Disposition': `attachment; filename="${encodeURIComponent(fileName)}"`,
    });

    const stream = fs.createReadStream(filePath);
    stream.pipe(res);
  }
}
