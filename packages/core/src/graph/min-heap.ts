/**
 * Binary min-heap supporting O(log N) push/pop and O(1) peek.
 * Used by Kahn's topological sort to guarantee canonical lexicographic ordering.
 */
export class BinaryMinHeap<T> {
  private readonly items: T[] = [];

  constructor(private readonly compare: (a: T, b: T) => number) {}

  get size(): number {
    return this.items.length;
  }

  peek(): T | undefined {
    return this.items[0];
  }

  push(value: T): void {
    this.items.push(value);
    this.siftUp(this.items.length - 1);
  }

  pop(): T | undefined {
    const first = this.items[0];
    if (first === undefined) {
      return undefined;
    }
    const last = this.items.pop();
    if (this.items.length > 0 && last !== undefined) {
      this.items[0] = last;
      this.siftDown(0);
    }
    return first;
  }

  private siftUp(startIndex: number): void {
    let index = startIndex;
    while (index > 0) {
      const parentIndex = (index - 1) >> 1;
      const current = this.items[index];
      const parent = this.items[parentIndex];
      if (current === undefined || parent === undefined || this.compare(current, parent) >= 0) {
        break;
      }
      this.items[index] = parent;
      this.items[parentIndex] = current;
      index = parentIndex;
    }
  }

  private siftDown(startIndex: number): void {
    let index = startIndex;
    const length = this.items.length;
    while (true) {
      const left = index * 2 + 1;
      const right = left + 1;
      let smallest = index;

      const smallestVal = this.items[smallest];
      if (smallestVal === undefined) {
        break;
      }

      if (left < length) {
        const leftVal = this.items[left];
        if (leftVal !== undefined && this.compare(leftVal, smallestVal) < 0) {
          smallest = left;
        }
      }

      if (right < length) {
        const rightVal = this.items[right];
        const currentSmallest = this.items[smallest];
        if (
          rightVal !== undefined &&
          currentSmallest !== undefined &&
          this.compare(rightVal, currentSmallest) < 0
        ) {
          smallest = right;
        }
      }

      if (smallest === index) {
        break;
      }

      const target = this.items[smallest];
      const current = this.items[index];
      if (target === undefined || current === undefined) {
        break;
      }
      this.items[index] = target;
      this.items[smallest] = current;
      index = smallest;
    }
  }
}
