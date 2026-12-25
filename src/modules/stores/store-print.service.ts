import {
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { readFile } from 'fs/promises';
import { join } from 'path';
import * as QRCode from 'qrcode';
import { Repository } from 'typeorm';

import { Store } from './entities/store.entity';
import { recruitmentPageUrl } from './recruitment-page';

/** Khổ A5 dọc (148 × 210 mm) theo point — đơn vị của trang PDF. */
const A5_WIDTH_PT = (148 / 25.4) * 72;
const A5_HEIGHT_PT = (210 / 25.4) * 72;
/** Hai bảng được vẽ trong Figma trên khung 420 × 594; toạ độ bên dưới theo khung này. */
const DESIGN_WIDTH = 420;
const DESIGN_HEIGHT = 594;
const QR_COLOR = '#0B1B3A';

interface BoardLayout {
  /** Ảnh nền trong assets/print, ô QR để trống. */
  template: string;
  title: string;
  qr: { x: number; y: number; size: number };
  /** Có logo đè giữa mã → bắt buộc mức sửa lỗi H. */
  logo?: { pad: number; width: number; height: number };
}

/** Figma 2092:531. */
const ATTENDANCE_BOARD: BoardLayout = {
  template: 'attendance-a5.jpg',
  title: 'Bảng chấm công Timeso',
  qr: { x: 126, y: 244, size: 168 },
};

/** Figma 2103:564. */
const RECRUITMENT_POSTER: BoardLayout = {
  template: 'recruitment-a5.jpg',
  title: 'Bảng tuyển dụng Timeso',
  qr: { x: 132, y: 334, size: 156 },
  logo: { pad: 32, width: 26, height: 21.3 },
};

/**
 * Bảng A5 thiết kế sẵn để chủ cửa hàng in: nền là ảnh tĩnh, chỉ mã QR vẽ theo
 * từng cửa hàng. Xuất PDF (không phải PNG) để in ra đúng khổ A5 và để iOS không
 * hiện mục "Lưu hình ảnh" — app chủ chưa khai báo quyền ghi thư viện ảnh nên
 * bấm vào mục đó app sẽ bị hệ điều hành đóng.
 */
@Injectable()
export class StorePrintService {
  private readonly logger = new Logger(StorePrintService.name);

  constructor(
    @InjectRepository(Store)
    private readonly storeRepository: Repository<Store>,
  ) {}

  /** Mã trên bảng là storeId trần — app nhân viên quét để chấm công / kết nối. */
  async attendanceBoard(storeId: string): Promise<Buffer> {
    await this.assertStore(storeId);
    return this.render(ATTENDANCE_BOARD, storeId);
  }

  /** Mã trên bảng là link trang tuyển dụng công khai, quét bằng camera thường. */
  async recruitmentPoster(storeId: string): Promise<Buffer> {
    await this.assertStore(storeId);
    return this.render(RECRUITMENT_POSTER, recruitmentPageUrl(storeId));
  }

  private async assertStore(storeId: string): Promise<void> {
    const store = await this.storeRepository.findOne({
      where: { id: storeId },
      select: ['id'],
    });
    if (!store) throw new NotFoundException('Cửa hàng không tồn tại');
  }

  private async render(layout: BoardLayout, payload: string): Promise<Buffer> {
    const lib = this.loadCanvas();
    const assets = join(process.cwd(), 'assets', 'print');

    const background = new lib.Image();
    // Giữ nguyên JPEG trong PDF thay vì giải nén: file nhẹ và không giảm chất lượng.
    background.dataMode = lib.Image.MODE_MIME | lib.Image.MODE_IMAGE;
    background.src = await readFile(join(assets, layout.template));

    const canvas = lib.createCanvas(A5_WIDTH_PT, A5_HEIGHT_PT, 'pdf');
    const ctx = canvas.getContext('2d');
    ctx.scale(A5_WIDTH_PT / DESIGN_WIDTH, A5_HEIGHT_PT / DESIGN_HEIGHT);
    drawAtFullResolution(ctx, background, 0, 0, DESIGN_WIDTH, DESIGN_HEIGHT);

    const { modules } = QRCode.create(payload, {
      errorCorrectionLevel: layout.logo ? 'H' : 'M',
    });
    const { x, y, size } = layout.qr;
    const cell = size / modules.size;
    // Chồng nhẹ các ô để trình xem PDF không hiện khe trắng giữa hai hàng.
    const overlap = cell * 0.04;
    ctx.fillStyle = QR_COLOR;
    for (let row = 0; row < modules.size; row++) {
      for (let col = 0; col < modules.size; col++) {
        if (!modules.get(row, col)) continue;
        ctx.fillRect(x + col * cell, y + row * cell, cell + overlap, cell + overlap);
      }
    }

    if (layout.logo) {
      const { pad, width, height } = layout.logo;
      const cx = x + size / 2;
      const cy = y + size / 2;
      const mark = new lib.Image();
      mark.src = await readFile(join(assets, 'timeso-mark.png'));
      ctx.fillStyle = '#FFFFFF';
      ctx.fillRect(cx - pad / 2, cy - pad / 2, pad, pad);
      drawAtFullResolution(ctx, mark, cx - width / 2, cy - height / 2, width, height);
    }

    return canvas.toBuffer('application/pdf', { title: layout.title });
  }

  /** `canvas` là phụ thuộc native tuỳ chọn (xem FaceRecognitionService). */
  private loadCanvas(): any {
    try {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      return require('canvas');
    } catch (error) {
      this.logger.error(`canvas unavailable: ${(error as Error).message}`);
      throw new ServiceUnavailableException(
        'Máy chủ chưa sẵn sàng tạo bảng in. Vui lòng thử lại sau.',
      );
    }
  }
}

/**
 * `drawImage(img, x, y, w, h)` của node-canvas thu ảnh xuống đúng w × h điểm rồi
 * mới nhúng vào PDF, nên nền A5 chỉ còn 420 px và in ra bị mờ. Vẽ ở kích thước
 * gốc, để ma trận toạ độ thu nhỏ, thì ảnh giữ nguyên độ phân giải.
 */
function drawAtFullResolution(
  ctx: any,
  image: any,
  x: number,
  y: number,
  width: number,
  height: number,
): void {
  ctx.save();
  ctx.translate(x, y);
  ctx.scale(width / image.width, height / image.height);
  ctx.drawImage(image, 0, 0);
  ctx.restore();
}
