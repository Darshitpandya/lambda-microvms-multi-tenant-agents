FROM public.ecr.aws/lambda/microvms:al2023-minimal@sha256:10fe67044ef13e1795b8ae8281fdaa3fe2efb26ecd101e9223beb169c4c373da

# Install Python 3.12
RUN dnf install -y python3.12 python3.12-pip && dnf clean all

WORKDIR /app

# Copy source BEFORE pip install so the microvm_agent package is built
# with actual module files. (Previous ordering copied src/ AFTER pip install,
# producing a 1,111-byte empty wheel that caused 'No module named microvm_agent'.)
COPY pyproject.toml ./
COPY src/ ./src/

# Install package + all dependencies (faiss-cpu, boto3, langfuse, numpy)
RUN pip3.12 install --no-cache-dir .

# No secrets, no keys, no Langfuse credentials in the image.
# All credentials injected at MicroVM run time via run_hook runHookPayload.
# The Bedrock boto3 client is initialised in run_hook.py, not here.

# Entry point — long-lived HTTP server on port 8080
ENTRYPOINT ["python3.12", "-m", "microvm_agent"]
