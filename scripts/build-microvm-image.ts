#!/usr/bin/env ts-node
/**
 * build-microvm-image.ts
 *
 * Packages microvm/ into a ZIP, uploads to S3,
 * creates a Lambda MicroVM image, polls until CREATED,
 * and saves the image ARN to SSM Parameter Store.
 *
 * Usage: src/infra/node_modules/.bin/ts-node src/scripts/build-microvm-image.ts
 * (up.sh runs it with CDK_DEPLOY_ACCOUNT exported)
 */
import { execSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';

const REGION  = process.env.AWS_REGION ?? process.env.CDK_DEPLOY_REGION ?? 'us-west-2';
// AWS_PROFILE: read from environment — set in .env locally or as CI/CD env var in pipelines.
// When unset (e.g. pipeline with IAM role), AWS CLI and SDK use the default credential chain.
const PROFILE = process.env.AWS_PROFILE;
const PROFILE_FLAG = PROFILE ? `--profile ${PROFILE}` : '';
const ACCOUNT = process.env.CDK_DEPLOY_ACCOUNT ?? process.env.CDK_DEFAULT_ACCOUNT ?? (() => {
  throw new Error('CDK_DEPLOY_ACCOUNT not set. Run demo/00-preflight.sh first.');
})();

const IMAGE_NAME     = 'microvms-rag-agent';
const IMAGE_ARN_PARAM = '/microvms/image-arn';

// Managed AL2023 base image — discovered via list-managed-microvm-images
const BASE_IMAGE_ARN = 'arn:aws:lambda:us-west-2:aws:microvm-image:al2023-1';

function run(cmd: string): string {
  return execSync(cmd, { stdio: ['pipe', 'pipe', 'inherit'] }).toString().trim();
}

async function main(): Promise<void> {
  console.log('=== Building Lambda MicroVM Image ===\n');

  // 1. Get artifacts bucket from CloudFormation outputs
  const bucketName = run(
    `aws cloudformation describe-stacks --stack-name StorageStack \
      --region ${REGION} ${PROFILE_FLAG} \
      --query 'Stacks[0].Outputs[?OutputKey==\`ArtifactsBucketName\`].OutputValue' \
      --output text`
  );
  console.log(`→ Artifacts bucket: ${bucketName}`);

  // 2. Get build role ARN from MicrovmImageStack outputs
  const buildRoleArn = run(
    `aws cloudformation describe-stacks --stack-name MicrovmImageStack \
      --region ${REGION} ${PROFILE_FLAG} \
      --query 'Stacks[0].Outputs[?OutputKey==\`ImageBuildRoleArn\`].OutputValue' \
      --output text`
  );
  console.log(`→ Build role: ${buildRoleArn}`);

  // 3. Package microvm/ into ZIP
  const zipPath = '/tmp/microvm.zip';
  const repoRoot = process.cwd();  // always run from repo root via up.sh
  run(`cd ${repoRoot}/src/microvm && zip -r ${zipPath} . -x "*.pyc" -x "__pycache__/*" -x "tests/*" -x ".venv/*" -x "*.egg-info/*"`);
  console.log(`→ Packaged to ${zipPath}`);

  // 4. Upload to S3
  const s3Key = `microvm/microvm-${Date.now()}.zip`;
  run(`aws s3 cp ${zipPath} s3://${bucketName}/${s3Key} --region ${REGION} ${PROFILE_FLAG}`);
  console.log(`→ Uploaded to s3://${bucketName}/${s3Key}`);

  // 5. Create or update MicroVM image
  console.log('→ Creating MicroVM image (this takes 3-5 minutes)...');

  const codeArtifact = JSON.stringify({ uri: `s3://${bucketName}/${s3Key}` });

  // Hooks: enable all four lifecycle hooks at port 8080 (where server.py listens)
  // microvmImageHooks.ready required when any lifecycle hook is enabled
  const hooks = JSON.stringify({
    port: 8080,
    microvmHooks: {
      run:                      'ENABLED',
      runTimeoutInSeconds:      30,
      resume:                   'ENABLED',
      resumeTimeoutInSeconds:   30,
      suspend:                  'ENABLED',
      suspendTimeoutInSeconds:  30,
      terminate:                'ENABLED',
      terminateTimeoutInSeconds:30,
    },
    microvmImageHooks: {
      ready:                 'ENABLED',
      readyTimeoutInSeconds: 30,
    },
  });

  // 1024 MiB — sized for the demo workload.
  //
  // Memory sizing analysis for 847 docs × 15 chunks:
  //   Text data:           ~6.5 MB  (847 × 15 × ~512 chars)
  //   FAISS IndexFlatL2:   ~50 MB   (12,705 embeddings × 1024 dims × 4 bytes)
  //   FAISS overhead:      ~20 MB   (index metadata, internal structures)
  //   Python runtime:      ~80 MB   (CPython 3.12 baseline)
  //   boto3 + urllib3:     ~50 MB
  //   faiss-cpu + numpy:   ~100 MB
  //   Working memory:      ~100 MB  (embedding batches, response buffers)
  //   Total peak:          ~406 MB  — 1024 MiB provides 618 MB headroom
  //
  // Scale guidance:
  //   10k docs × 15 chunks (150k vectors): requires ~600 MB for vectors alone
  //   → upgrade to 2048 MiB for large corpora
  //   Set MICROVM_MEMORY_MIB env var before running up.sh to override.
  const memoryMiB = parseInt(process.env.MICROVM_MEMORY_MIB ?? '1024');
  const resources = JSON.stringify([{ minimumMemoryInMiB: memoryMiB }]);

  const sharedArgs = `\
      --base-image-arn ${BASE_IMAGE_ARN} \
      --build-role-arn ${buildRoleArn} \
      --code-artifact '${codeArtifact}' \
      --hooks '${hooks}' \
      --resources '${resources}' \
      --region ${REGION} ${PROFILE_FLAG} \
      --output json`;

  let createResult: Record<string, string>;
  try {
    // Try create first (new image)
    createResult = JSON.parse(run(
      `aws lambda-microvms create-microvm-image --name ${IMAGE_NAME} ${sharedArgs}`
    ));
  } catch {
    // Image already exists (from a previous failed build) — update it
    console.log('  Image already exists — updating to new version...');
    // ARN format: arn:aws:lambda:<region>:<account>:microvm-image:<name>
    const existingArn = `arn:aws:lambda:${REGION}:${ACCOUNT}:microvm-image:${IMAGE_NAME}`;
    createResult = JSON.parse(run(
      `aws lambda-microvms update-microvm-image --image-identifier ${existingArn} ${sharedArgs}`
    ));
  }

  const imageArn: string = createResult.imageArn ?? createResult.ImageArn;
  console.log(`→ Image ARN: ${imageArn}`);

  // 6. Poll until CREATED (state field — either CREATING or UPDATING)
  let state = createResult.state ?? 'CREATING';
  const waitStates = new Set(['CREATING', 'UPDATING']);
  while (waitStates.has(state)) {
    await new Promise(r => setTimeout(r, 15000));
    const getResult = JSON.parse(run(
      `aws lambda-microvms get-microvm-image \
        --image-identifier ${imageArn} \
        --region ${REGION} ${PROFILE_FLAG} \
        --output json`
    ));
    state = getResult.state ?? getResult.State ?? 'CREATING';
    console.log(`  State: ${state}`);
  }

  if (state !== 'CREATED' && state !== 'UPDATED') {
    throw new Error(`MicroVM image build failed with state: ${state}`);
  }

  // 7. Save image ARN to SSM
  run(
    `aws ssm put-parameter \
      --name ${IMAGE_ARN_PARAM} \
      --value ${imageArn} \
      --type String \
      --overwrite \
      --region ${REGION} ${PROFILE_FLAG}`
  );

  console.log(`\n✓ MicroVM image ready: ${imageArn}`);
  console.log(`✓ Image ARN saved to SSM: ${IMAGE_ARN_PARAM}`);
}

main().catch(err => {
  console.error('✗', err.message);
  process.exit(1);
});
