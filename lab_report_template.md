# II 3502 - Introduction to Apache Kafka - Lab report

> **Submission guidelines:**
> - Edit this template with the tool of your choice (VS Code / Markdown, Word, Google Docs, Notion...) and **export as a single PDF** named `LASTNAME_Firstname_Kafka_Lab.pdf` to upload on Moodle.
> - **Keep all question headings (`Question 0` to `Question 20`) in order** (leave unanswered bonus questions blank or mark as *N/A*).
> - **Screenshots are optional** — prefer 2 to 5 concise, clear lines per question.
> - **Paste code snippets as text** rather than screenshots.

## Student name


## Question 0: Kafka use cases
Answer...


## Question 1: What’s a Kafka topic?


## Question 2: Can an event inside Kafka be modified?


## Question 3: What does `unfenced` mean for a Kafka broker? In which cases can a broker be reported as `fenced`?


## Question 4: Can a Kafka cluster still work properly if the KRaft controller quorum is unavailable?


## Question 5: Based on Prometheus metric, which broker id is receiving the load?


## Question 6: What is a kafka offset?


## Question 7: Is the application fault-tolerant? How to solve the issue?


## Question 8: Is the kafka replication model a master-follower or a master-master?


## Question 9: Is this configuration scalable? Why?


## Question 10: How is the producer choosing partition of a record?


## Question 11: By checking Prometheus, why is one server receiving more messages than others?


## Question 12: Is edu.isep.ii3502.kafka.BasicConsumer a scalable and a fault-tolerant application?


## Question 13 - Bonus: Explain why edu.isep.ii3502.kafka.consumergroup.ConsumerWithinAConsumerGroup is a scalable and fault-tolerant application.


## Question 14 - Bonus: What happen if you launch 5 instances of the ConsumerWithinAConsumerGroup? Are all instances receiving records? Why?


## Question 15 - Bonus: How do you think kafka is storing consumer offset? Is the consumer application delivery an `at-least-once`, `at-most-once` or `exactly-once`? How to have your consumer application `exactly-once`?


## Question 16 - Bonus: Explain how you can partition data to avoid having data inconsistency when you have multiple instances of your application?


## Question 17 - Bonus: Explain the relationship between kafka record key and kafka partition.


## Question 18 - Bonus: Is your application scalable and fault-tolerant with my-topic-rf2-p4 topic, consumer group and key partitioning? Why?


## Question 19 - Bonus: For a topic with multiple partitions, and a consumer reading all partitions. Do you have a global order of records (all records are read in the same order as they were sent)? Why? Which order guarantee do you have?


## Question 20 - Bonus: For all ack settings (0, 1, all) indicate if it is `at-least-once` (can generate duplicates), `at-most-once`(can generate messages lost) or `exactly-once`?
