import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  IsInt,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
  ValidateIf,
} from 'class-validator';
import { EventRowDto } from '../../reports/dto/list.dto';

export const BOOKMARKS_DEFAULT_LIMIT = 50;
export const BOOKMARKS_MAX_LIMIT = 200;

export class UpsertBookmarkDto {
  @ApiPropertyOptional({
    type: String,
    nullable: true,
    maxLength: 500,
    description:
      'Optional personal note for this bookmarked event. Pass null or empty string to clear.',
  })
  @IsOptional()
  @ValidateIf((_, v) => v !== null)
  @IsString()
  @MaxLength(500)
  note?: string | null;
}

export class EventBookmarkDto {
  @ApiProperty() eventId!: string;
  @ApiProperty({ type: String, nullable: true }) note!: string | null;
  @ApiProperty({ description: 'UTC ISO timestamp when bookmarked' })
  createdAt!: string;
}

export class BookmarkQueryDto {
  @ApiPropertyOptional({
    description: 'Opaque `nextCursor` from the previous page',
  })
  @IsOptional()
  @IsString()
  cursor?: string;

  @ApiPropertyOptional({
    type: Number,
    default: BOOKMARKS_DEFAULT_LIMIT,
    maximum: BOOKMARKS_MAX_LIMIT,
  })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(BOOKMARKS_MAX_LIMIT)
  limit?: number;
}

export class BookmarkRowDto {
  @ApiProperty({ type: EventRowDto })
  event!: EventRowDto;

  @ApiProperty({ type: String, nullable: true })
  note!: string | null;

  @ApiProperty({ description: 'UTC ISO timestamp when bookmarked' })
  bookmarkedAt!: string;
}

export class BookmarkPageDto {
  @ApiProperty({ type: [BookmarkRowDto] })
  rows!: BookmarkRowDto[];

  @ApiProperty({ type: String, nullable: true })
  nextCursor!: string | null;
}
