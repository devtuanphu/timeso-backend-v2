import { Controller, Get, Param, Query, UseGuards } from '@nestjs/common';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { StoreOwnerOnly } from './guards/store-owner-only.decorator';
import { StoreOwnerOnlyGuard } from './guards/store-owner-only.guard';
import { GetUser } from '../auth/decorators/get-user.decorator';
import {
  ShiftAggregationService,
  StaffingStatus,
} from './shift-aggregation.service';

@Controller('stores')
@UseGuards(JwtAuthGuard, StoreOwnerOnlyGuard)
export class ShiftAggregationController {
  constructor(private readonly aggService: ShiftAggregationService) {}

  /**
   * GET /stores/:storeId/shifts/slots
   * List shift slots với filter + aggregations
   */
  @StoreOwnerOnly()
  @Get(':storeId/shifts/slots')
  async getShiftSlots(
    @Param('storeId') storeId: string,
    @Query('from') from: string,
    @Query('to') to: string,
    @Query('type') type: string,
    @Query('staffingStatus') staffingStatus: StaffingStatus,
    @Query('page') page: string,
    @Query('limit') limit: string,
    @GetUser() user: any,
  ) {
    return this.aggService.getShiftSlots({
      storeId,
      from,
      to,
      type,
      staffingStatus,
      page: page ? parseInt(page, 10) : 1,
      limit: limit ? parseInt(limit, 10) : 50,
      ownerAccountId: user.userId,
    });
  }

  /**
   * GET /stores/:storeId/shifts/summary
   * Stats summary (3 cards)
   */
  @StoreOwnerOnly()
  @Get(':storeId/shifts/summary')
  async getShiftSummary(
    @Param('storeId') storeId: string,
    @Query('from') from: string,
    @Query('to') to: string,
    @GetUser() user: any,
  ) {
    return this.aggService.getShiftSummary({ storeId, from, to, ownerAccountId: user.userId });
  }

  /**
   * GET /stores/:storeId/shifts/operations-summary?from=YYYY-MM-DD&to=YYYY-MM-DD
   * Home chủ — "Vận hành & Hiệu suất": tỉ lệ hoàn thành ca, đi trễ, giờ ngoài kế hoạch.
   */
  @StoreOwnerOnly()
  @Get(':storeId/shifts/operations-summary')
  async getOperationsSummary(
    @Param('storeId') storeId: string,
    @Query('from') from: string,
    @Query('to') to: string,
    @GetUser() user: any,
  ) {
    return this.aggService.getOperationsSummary({ storeId, from, to, ownerAccountId: user.userId });
  }

  /**
   * GET /stores/:storeId/shifts/operations-details?from=YYYY-MM-DD&to=YYYY-MM-DD
   * Home chủ — popup chi tiết của thẻ "Vận hành & Hiệu suất": từng lượt (nhân
   * viên × ca) đã duyệt, không nghỉ phép. KHAI BÁO TRƯỚC ':storeId/shifts/:shiftSlotId'
   * để "operations-details" không bị bắt nhầm thành shiftSlotId.
   */
  @StoreOwnerOnly()
  @Get(':storeId/shifts/operations-details')
  async getOperationsDetails(
    @Param('storeId') storeId: string,
    @Query('from') from: string,
    @Query('to') to: string,
    @GetUser() user: any,
  ) {
    return this.aggService.getOperationsDetails({ storeId, from, to, ownerAccountId: user.userId });
  }

  /**
   * GET /stores/:storeId/staff-movements?from=YYYY-MM-DD&to=YYYY-MM-DD
   * Home chủ — popup "Biến động nhân sự": người vào làm / nghỉ việc trong kỳ.
   */
  @StoreOwnerOnly()
  @Get(':storeId/staff-movements')
  async getStaffMovements(
    @Param('storeId') storeId: string,
    @Query('from') from: string,
    @Query('to') to: string,
    @GetUser() user: any,
  ) {
    return this.aggService.getStaffMovements({ storeId, from, to, ownerAccountId: user.userId });
  }

  /**
   * GET /stores/:storeId/home-alerts
   * Home chủ — thẻ "Cần xử lý ngay": thiếu nhân sự / hiệu quả giảm / vượt quỹ lương.
   */
  @StoreOwnerOnly()
  @Get(':storeId/home-alerts')
  async getHomeAlerts(
    @Param('storeId') storeId: string,
    @GetUser() user: any,
  ) {
    return this.aggService.getHomeAlerts({
      storeId,
      ownerAccountId: user.userId,
    });
  }

  /**
   * GET /stores/:storeId/shifts/month-summary
   * Month summary (ca đủ/thiếu/thiếu nghiêm trọng)
   */
  @StoreOwnerOnly()
  @Get(':storeId/shifts/month-summary')
  async getMonthSummary(
    @Param('storeId') storeId: string,
    @Query('year') year: string,
    @Query('month') month: string,
    @GetUser() user: any,
  ) {
    return this.aggService.getMonthSummary({
      storeId,
      year: parseInt(year, 10),
      month: parseInt(month, 10),
      ownerAccountId: user.userId,
    });
  }

  /**
   * GET /stores/:storeId/shifts/suggestions
   * Gợi ý nhân viên cho ca thiếu
   */
  @StoreOwnerOnly()
  @Get(':storeId/shifts/suggestions')
  async getShiftSuggestions(
    @Param('storeId') storeId: string,
    @Query('from') from: string,
    @Query('to') to: string,
    @Query('limit') limit: string,
    @GetUser() user: any,
  ) {
    return this.aggService.getShiftSuggestions({
      storeId,
      from,
      to,
      limit: limit ? parseInt(limit, 10) : 3,
      ownerAccountId: user.userId,
    });
  }

  /**
   * GET /stores/:storeId/shifts/:shiftSlotId
   * Chi tiết 1 ca
   */
  @StoreOwnerOnly()
  @Get(':storeId/shifts/:shiftSlotId')
  async getShiftDetail(
    @Param('storeId') storeId: string,
    @Param('shiftSlotId') shiftSlotId: string,
    @GetUser() user: any,
  ) {
    return this.aggService.getShiftDetail({ storeId, shiftSlotId, ownerAccountId: user.userId });
  }

  /**
   * GET /stores/:storeId/employees/:empId/schedule-grid
   * Lịch nhân viên dạng grid
   */
  @Get(':storeId/employees/:empId/schedule-grid')
  async getEmployeeScheduleGrid(
    @Param('storeId') storeId: string,
    @Param('empId') empId: string,
    @Query('from') from: string,
    @Query('to') to: string,
    @GetUser() user: any,
  ) {
    return this.aggService.getEmployeeScheduleGrid({
      storeId,
      employeeId: empId,
      from,
      to,
      ownerAccountId: user.userId,
    });
  }

  /**
   * GET /stores/:storeId/employees/:empId/activities
   * Lấy danh sách hoạt động tổng hợp của nhân viên
   */
  @Get(':storeId/employees/:empId/activities')
  async getEmployeeActivities(
    @Param('storeId') storeId: string,
    @Param('empId') empId: string,
    @Query('from') from: string,
    @Query('to') to: string,
    @GetUser() user: any,
  ) {
    return this.aggService.getEmployeeActivities({
      storeId,
      employeeId: empId,
      from,
      to,
      ownerAccountId: user.userId,
    });
  }

  /**
   * GET /stores/:storeId/employees/:empId/requests
   * Lịch sử yêu cầu ("Xin phép") của nhân viên: nghỉ phép, tăng ca / bổ sung
   * công, đổi ca và đăng ký ca — gộp, phân trang keyset mới nhất trước.
   *
   * Dùng chung guard (JwtAuthGuard + StoreOwnerOnlyGuard pass-through, KHÔNG
   * @StoreOwnerOnly) và cùng quyền assertEmployeeCalendarAccess như /activities:
   * chủ cửa hàng xem bất kỳ ai, nhân viên chỉ xem của chính mình.
   */
  @Get(':storeId/employees/:empId/requests')
  async getEmployeeRequests(
    @Param('storeId') storeId: string,
    @Param('empId') empId: string,
    @Query('limit') limit: string,
    @Query('cursor') cursor: string,
    @GetUser() user: any,
  ) {
    return this.aggService.getEmployeeRequestHistory({
      storeId,
      employeeId: empId,
      limit,
      cursor,
      ownerAccountId: user.userId,
    });
  }
}
