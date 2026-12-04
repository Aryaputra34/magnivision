import { Injectable } from '@nestjs/common';
import {
  createValidator,
  loadRegistry,
  type Registry,
  type Validator,
} from '@magnivision/contracts';

/** The use case contracts from @magnivision/contracts, loaded once per process. */
@Injectable()
export class ContractsService {
  readonly registry: Registry = loadRegistry();
  readonly validator: Validator = createValidator(this.registry);
}
