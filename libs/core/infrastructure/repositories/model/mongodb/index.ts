import { Document, Types } from 'mongoose';

/** A stored document; `TId` is the type of its `_id` (an ObjectId unless the
 *  model chooses its own key). */
export class CoreDocument<TId = Types.ObjectId> extends Document<TId> {}
