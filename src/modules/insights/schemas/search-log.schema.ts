import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document } from 'mongoose';

export type SearchLogDocument = SearchLog & Document;

/**
 * What people looked for and did not find.
 *
 * A pharmacy cannot stock what nobody tells it about. Recording searches with zero results turns "students keep asking" into a list, and a list is something a
 * buyer can act on.
 */
@Schema({ timestamps: true })
export class SearchLog {
  @Prop({ type: String, required: true, trim: true, lowercase: true })
  term: string;

  @Prop({ type: Number, default: 0 })
  results: number;

  @Prop({ type: String, default: '' })
  campus?: string;
}

export const SearchLogSchema = SchemaFactory.createForClass(SearchLog);
SearchLogSchema.index({ term: 1, createdAt: -1 });
