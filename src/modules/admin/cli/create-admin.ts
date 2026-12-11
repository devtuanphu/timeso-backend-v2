import { NestFactory } from '@nestjs/core';
import { DataSource } from 'typeorm';
import * as bcrypt from 'bcrypt';
import * as readline from 'readline';
import { AdminCliModule } from './admin-cli.module';
import { AdminAccount, AdminRole } from '../entities/admin-account.entity';

const BCRYPT_COST = 10;

interface CliArgs {
  email?: string;
  name?: string;
  role?: string;
}

function parseArgs(argv: string[]): CliArgs {
  const args: CliArgs = {};
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    const take = () => argv[++i];
    if (token === '--email') args.email = take();
    else if (token === '--name') args.name = take();
    else if (token === '--role') args.role = take();
  }
  return args;
}

/** Read a password from the TTY without echoing it. */
function promptPassword(): Promise<string> {
  return new Promise((resolve, reject) => {
    const rl = readline.createInterface({
      input: process.stdin,
      output: process.stdout,
    });
    const stdout = process.stdout as NodeJS.WriteStream & { _writeToOutput?: unknown };
    const original = (rl as unknown as { _writeToOutput?: (s: string) => void })
      ._writeToOutput;
    (rl as unknown as { _writeToOutput: (s: string) => void })._writeToOutput =
      () => {
        // Suppress echo.
      };
    process.stdout.write('Admin password: ');
    rl.question('', (answer) => {
      (rl as unknown as { _writeToOutput?: unknown })._writeToOutput = original;
      rl.close();
      stdout.write('\n');
      resolve(answer);
    });
    rl.on('error', reject);
  });
}

async function resolvePassword(): Promise<string> {
  // Never read the password from argv (it leaks into process listings/history).
  const fromEnv = process.env.ADMIN_PASSWORD;
  if (typeof fromEnv === 'string' && fromEnv.length > 0) return fromEnv;
  if (process.stdin.isTTY) return promptPassword();
  // Non-interactive and no env var: read one line from stdin.
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin });
    rl.once('line', (line) => {
      rl.close();
      resolve(line);
    });
  });
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const email = (args.email || '').trim();
  const fullName = (args.name || '').trim();
  const role = (args.role || '').trim().toUpperCase();

  if (!email || !email.includes('@')) {
    throw new Error('Missing or invalid --email');
  }
  if (!fullName) {
    throw new Error('Missing --name');
  }
  const validRoles: string[] = [AdminRole.SUPER_ADMIN, AdminRole.VIEWER];
  if (!validRoles.includes(role)) {
    throw new Error(`--role must be ${AdminRole.SUPER_ADMIN} or ${AdminRole.VIEWER}`);
  }

  const password = await resolvePassword();
  if (!password || password.length < 8) {
    throw new Error('Password must be at least 8 characters');
  }

  const app = await NestFactory.createApplicationContext(AdminCliModule, {
    logger: ['error'],
  });
  try {
    const dataSource = app.get(DataSource);
    const repo = dataSource.getRepository(AdminAccount);
    const existing = await repo
      .createQueryBuilder('a')
      .where('lower(a.email) = lower(:email)', { email })
      .getOne();
    if (existing) {
      throw new Error(`An admin with email ${email} already exists`);
    }
    const passwordHash = await bcrypt.hash(password, BCRYPT_COST);
    const created = await repo.save(
      repo.create({ email, fullName, role: role as AdminRole, passwordHash }),
    );
    // Never print the password or hash.
    process.stdout.write(
      `Created admin ${created.id} <${created.email}> role=${created.role}\n`,
    );
  } finally {
    await app.close();
  }
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    process.stderr.write(`create-admin failed: ${(err as Error).message}\n`);
    process.exit(1);
  });
