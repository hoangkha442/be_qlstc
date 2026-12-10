import {
  Body,
  Controller,
  Get,
  HttpCode,
  Injectable,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiProperty,
  ApiPropertyOptional,
  ApiTags,
} from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayNotEmpty,
  ArrayUnique,
  IsArray,
  IsInt,
  Matches,
  Max,
  Min,
} from 'class-validator';
import { Database } from '../database/database.module.js';
import { AcademicService } from '../academic/academic.service.js';
import { StudentGuard } from './student-auth.js';
import type { StudentRequest } from './student-auth.js';

export class StudentNotificationQuery {
  @ApiPropertyOptional({ default: 1 })
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100000)
  page = 1;
  @ApiPropertyOptional({ default: 20 })
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(50)
  limit = 20;
}
export class ReadNotificationsDto {
  @ApiProperty({ type: [String] })
  @IsArray()
  @ArrayNotEmpty()
  @ArrayMaxSize(50)
  @ArrayUnique()
  @Matches(/^(?:assignment:[a-f\d]{24}|overdue:[a-f\d]{24}:\d{1,16})$/, {
    each: true,
  })
  ids: string[];
}
interface WorkNotification {
  id: string;
  type: 'assignment' | 'overdue';
  title: string;
  createdAt: Date;
  dueAt: Date;
  assignment: { id: string; title: string; pathId: string; pathTitle: string };
}
@Injectable()
export class StudentNotificationsService {
  constructor(
    private readonly db: Database,
    private readonly academic: AcademicService,
  ) {}
  private async visible(student: StudentRequest['student']) {
    const enrollments = await this.db.enrollments
      .find({
        studentId: student.id,
        lecturerId: student.lecturerId,
        active: true,
      })
      .select('pathId')
      .lean();
    if (!enrollments.length) return [];
    const paths = await this.db.learningPaths
      .find({
        _id: { $in: enrollments.map((enrollment) => enrollment.pathId) },
        lecturerId: student.lecturerId,
        published: true,
        archived: false,
      })
      .select('title')
      .lean();
    if (!paths.length) return [];
    const pathIds = paths.map((path) => path._id);
    const modules = await this.db.learningModules
      .find({
        pathId: { $in: pathIds },
        lecturerId: student.lecturerId,
        published: true,
        archived: false,
      })
      .select('pathId')
      .lean();
    const lessons = await this.db.lessons
      .find({
        pathId: { $in: pathIds },
        moduleId: { $in: modules.map((module) => module._id) },
        lecturerId: student.lecturerId,
        published: true,
        archived: false,
      })
      .select('pathId moduleId')
      .lean();
    const moduleMap = new Map(
      modules.map((module) => [module._id.toString(), module]),
    );
    const lessonMap = new Map(
      lessons.map((lesson) => [lesson._id.toString(), lesson]),
    );
    const assignments = await this.db.assignments
      .find({
        pathId: { $in: pathIds },
        lecturerId: student.lecturerId,
        category: 'specialized',
        archived: false,
      })
      .select(
        'title pathId moduleId lessonId createdAt dueAt opensAt manuallyClosed allowLate archived',
      )
      .lean();
    const visible = assignments.filter((assignment) => {
      if (!assignment.moduleId) return !assignment.lessonId;
      const module = moduleMap.get(assignment.moduleId.toString());
      if (!module || !module.pathId.equals(assignment.pathId)) return false;
      if (!assignment.lessonId) return true;
      const lesson = lessonMap.get(assignment.lessonId.toString());
      return (
        !!lesson &&
        lesson.pathId.equals(assignment.pathId) &&
        lesson.moduleId.equals(assignment.moduleId)
      );
    });
    const work = await this.academic.withStudentSubmissions(
      visible,
      student.id,
      student.lecturerId,
    );
    const pathMap = new Map(
      paths.map((path) => [path._id.toString(), path.title]),
    );
    const notifications: WorkNotification[] = [];
    const now = new Date();
    for (const assignment of work) {
      const base = {
        dueAt: assignment.dueAt,
        assignment: {
          id: assignment._id.toString(),
          title: assignment.title,
          pathId: assignment.pathId!.toString(),
          pathTitle: pathMap.get(assignment.pathId!.toString()) ?? '',
        },
      };
      notifications.push({
        ...base,
        id: `assignment:${assignment._id}`,
        type: 'assignment',
        title: 'Bài tập mới',
        createdAt: assignment.createdAt ?? assignment._id.getTimestamp(),
      });
      if (!assignment.submission && assignment.dueAt < now)
        notifications.push({
          ...base,
          id: `overdue:${assignment._id}:${assignment.dueAt.getTime()}`,
          type: 'overdue',
          title: 'Quá hạn · Bạn chưa nộp bài',
          createdAt: assignment.dueAt,
        });
    }
    return notifications.sort(
      (a, b) =>
        b.createdAt.getTime() - a.createdAt.getTime() ||
        a.id.localeCompare(b.id),
    );
  }
  async list(student: StudentRequest['student'], q: StudentNotificationQuery) {
    const notifications = await this.visible(student);
    const reads = notifications.length
      ? await this.db.studentNotificationReads
          .find({
            studentId: student.id,
            notificationId: { $in: notifications.map((item) => item.id) },
          })
          .select('notificationId')
          .lean()
      : [];
    const readIds = new Set(reads.map((read) => read.notificationId));
    const unread = notifications.filter((item) => !readIds.has(item.id));
    return {
      items: notifications
        .slice((q.page - 1) * q.limit, q.page * q.limit)
        .map((item) => ({ ...item, read: readIds.has(item.id) })),
      total: notifications.length,
      unreadCount: unread.length,
      overdueCount: notifications.filter((item) => item.type === 'overdue')
        .length,
      page: q.page,
      limit: q.limit,
    };
  }
  async read(student: StudentRequest['student'], ids?: string[]) {
    const visible = await this.visible(student);
    const selected = ids
      ? visible.filter((item) => ids.includes(item.id))
      : visible;
    if (selected.length)
      await this.db.studentNotificationReads.bulkWrite(
        selected.map((item) => ({
          updateOne: {
            filter: { studentId: student.id, notificationId: item.id },
            update: { $setOnInsert: { readAt: new Date() } },
            upsert: true,
          },
        })),
        { ordered: false },
      );
    return { readCount: selected.length };
  }
}
@ApiTags('Thông báo học tập sinh viên')
@ApiBearerAuth()
@UseGuards(StudentGuard)
@Controller('student/notifications')
export class StudentNotificationsController {
  constructor(private readonly service: StudentNotificationsService) {}
  @Get() list(
    @Req() req: StudentRequest,
    @Query() query: StudentNotificationQuery,
  ) {
    return this.service.list(req.student, query);
  }
  @Post('read')
  @HttpCode(200)
  @Throttle({ default: { limit: 60, ttl: 60000 } })
  read(@Req() req: StudentRequest, @Body() body: ReadNotificationsDto) {
    return this.service.read(req.student, body.ids);
  }
  @Post('read-all')
  @HttpCode(200)
  @Throttle({ default: { limit: 10, ttl: 60000 } })
  readAll(@Req() req: StudentRequest) {
    return this.service.read(req.student);
  }
}
