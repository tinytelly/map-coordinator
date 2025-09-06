FROM node:18-alpine

# Install Python, pip, and other dependencies
RUN apk add --no-cache python3 py3-pip docker-cli py3-virtualenv aws-cli

# Create and activate virtual environment, then install uv
RUN python3 -m venv /venv
ENV PATH="/venv/bin:$PATH"
RUN pip3 install --no-cache-dir uv

# Set working directory
WORKDIR /app

# Copy package files
COPY package*.json ./
COPY tsconfig.json ./

# Install Node.js dependencies
RUN npm install

# Copy source code
COPY src/ ./src/

# Build TypeScript
RUN npm run build

# Install Python dependencies
COPY requirements.txt ./
RUN pip3 install -r requirements.txt

# Expose the stdio interface
CMD ["node", "dist/index.js"]