import {
  Controller,
  Get,
  Header,
  Param,
  ParseUUIDPipe,
  StreamableFile,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';

import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { StoreOwnerOnly } from './guards/store-owner-only.decorator';
import { StoreOwnerOnlyGuard } from './guards/store-owner-only.guard';
import { StorePrintService } from './store-print.service';

/**
 * Bảng A5 để in. Chỉ chủ cửa hàng tải được: nội dung không bí mật, nhưng dựng
 * PDF tốn CPU nên không mở công khai như `qr-download`.
 */
@ApiTags('Cửa hàng - Bảng in')
@ApiBearerAuth()
@Controller('stores')
@UseGuards(JwtAuthGuard, StoreOwnerOnlyGuard)
export class StorePrintController {
  constructor(private readonly storePrintService: StorePrintService) {}

  @StoreOwnerOnly()
  @Get(':storeId/print/attendance-board')
  @Header('Cache-Control', 'private, no-store')
  @ApiOperation({ summary: 'Bảng QR chấm công A5 (PDF)' })
  async attendanceBoard(
    @Param('storeId', new ParseUUIDPipe()) storeId: string,
  ): Promise<StreamableFile> {
    return pdf(
      await this.storePrintService.attendanceBoard(storeId),
      'timeso-bang-cham-cong-a5.pdf',
    );
  }

  @StoreOwnerOnly()
  @Get(':storeId/print/recruitment-poster')
  @Header('Cache-Control', 'private, no-store')
  @ApiOperation({ summary: 'Bảng tuyển dụng A5 (PDF)' })
  async recruitmentPoster(
    @Param('storeId', new ParseUUIDPipe()) storeId: string,
  ): Promise<StreamableFile> {
    return pdf(
      await this.storePrintService.recruitmentPoster(storeId),
      'timeso-bang-tuyen-dung-a5.pdf',
    );
  }
}

const pdf = (buffer: Buffer, fileName: string) =>
  new StreamableFile(buffer, {
    type: 'application/pdf',
    disposition: `attachment; filename="${fileName}"`,
    length: buffer.length,
  });
